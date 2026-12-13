import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

function requireValue(value, message) {
  if (!value) throw new Error(message)
}
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex') }
async function exists(file) {
  try { await fs.access(file); return true } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}
function run(command, args, { cwd, input, output, verbatim = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, windowsHide: true, windowsVerbatimArguments: verbatim,
      stdio: [input ?? 'ignore', output ?? 'inherit', 'inherit'],
    })
    const timer = setTimeout(() => { child.kill(); reject(new Error(command + ' timed out')) }, 180000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(command + ' failed: ' + code))
    })
  })
}
async function findOne(root, name) {
  const matches = []
  async function visit(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) await visit(file)
      else if (entry.isFile() && entry.name === name) matches.push(file)
    }
  }
  await visit(root)
  requireValue(matches.length === 1, 'Expected one installed ' + name + ', found ' + matches.length)
  return matches[0]
}
function elfLoadImage(bytes) {
  requireValue(bytes.length >= 64 && bytes.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) && bytes[5] === 1, 'Unsupported installed ELF format')
  const wide = bytes[4] === 2
  requireValue(wide || bytes[4] === 1, 'Unsupported ELF class')
  const integer = offset => {
    const value = wide ? bytes.readBigUInt64LE(offset) : BigInt(bytes.readUInt32LE(offset))
    requireValue(value <= BigInt(Number.MAX_SAFE_INTEGER), 'ELF value exceeds safe bounds')
    return Number(value)
  }
  const headerSize = wide ? 64 : 52
  const header = Buffer.from(bytes.subarray(0, headerSize))
  // strip can replace the section table, but must preserve the entire load image.
  header.fill(0, wide ? 40 : 32, wide ? 48 : 36)
  header.fill(0, wide ? 58 : 46, headerSize)
  const offset = integer(wide ? 32 : 28)
  const size = bytes.readUInt16LE(wide ? 54 : 42)
  const count = bytes.readUInt16LE(wide ? 56 : 44)
  requireValue(size === (wide ? 56 : 32) && count > 0 && offset + size * count <= bytes.length, 'Invalid ELF program header bounds')
  const loads = []
  for (let entry = offset; entry < offset + size * count; entry += size) {
    if (bytes.readUInt32LE(entry) !== 1) continue
    const start = integer(entry + (wide ? 8 : 4))
    const length = integer(entry + (wide ? 32 : 16))
    requireValue(start <= bytes.length && length <= bytes.length - start, 'Invalid ELF segment bounds')
    const content = Buffer.from(bytes.subarray(start, start + length))
    if (start === 0) {
      requireValue(length >= headerSize, 'ELF first segment is truncated')
      header.copy(content)
    }
    loads.push(hash(content))
  }
  requireValue(loads.length > 0, 'ELF has no load segments')
  return JSON.stringify([header.toString('hex'), bytes.subarray(offset, offset + size * count).toString('hex'), loads])
}

/**
 * For disposable GitHub-hosted runners only. The caller verifies candidate provenance
 * and artifact digests first, supplies an empty temp directory, and cleans that directory.
 * launch must stop the GUI and all of its children before resolving or rejecting.
 */
export async function smokeInstall({ manifest, directory, temp, launch }) {
  requireValue(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.env.ADAPTIVE_INSTALL_SMOKE === '1', 'Installer smoke is restricted to explicitly enabled disposable GitHub-hosted runners')
  requireValue(path.isAbsolute(directory) && path.isAbsolute(temp) && typeof launch === 'function', 'Absolute candidate/temp directories and a launch callback are required')
  requireValue((await fs.lstat(temp)).isDirectory() && !(await fs.lstat(temp)).isSymbolicLink() && (await fs.readdir(temp)).length === 0, 'Installer smoke temp must be an empty real directory')
  const candidate = await fs.realpath(directory)
  const scratch = await fs.realpath(temp)
  requireValue(candidate !== scratch && !scratch.startsWith(candidate + path.sep), 'Installer smoke temp must be outside the candidate directory')
  const windows = manifest.target?.endsWith('-windows-msvc')
  const mac = manifest.target?.endsWith('-apple-darwin')
  const linux = manifest.target?.includes('-linux-')
  requireValue((windows && process.platform === 'win32') || (mac && process.platform === 'darwin') || (linux && process.platform === 'linux'), 'Installer does not match runner OS')
  const guiName = 'clash-verge-adaptive' + (windows ? '.exe' : '')
  const coreName = 'verge-mihomo-adaptive' + (windows ? '.exe' : '')
  const names = [guiName, coreName, 'Country.mmdb', 'ASN.mmdb', 'geoip.dat', 'geosite.dat']
  const inventory = new Map()
  for (const name of names) {
    const matches = manifest.requiredFiles.filter(row => row.path.endsWith('/' + name))
    requireValue(matches.length === 1 && /^[a-f0-9]{64}$/.test(matches[0].sha256), 'Missing reference digest for ' + name)
    inventory.set(name, matches[0])
  }
  function artifact(kind) {
    const rows = manifest.artifacts.filter(row => row.kind === kind)
    requireValue(rows.length === 1 && path.basename(rows[0].name) === rows[0].name, 'Missing or unsafe artifact ' + kind)
    return path.join(candidate, rows[0].name)
  }
  let referenceGui
  if (linux) {
    const reference = path.join(scratch, 'reference')
    await fs.mkdir(reference)
    await run('tar', ['-xzf', artifact('portable-tar.gz'), '-C', reference])
    referenceGui = await fs.readFile(await findOne(reference, guiName))
    requireValue(hash(referenceGui) === inventory.get(guiName).sha256, 'Portable reference GUI digest mismatch')
  }
  async function verifyInstalled(root) {
    const files = new Map()
    for (const name of names) {
      const file = await findOne(root, name)
      const bytes = await fs.readFile(file)
      if (hash(bytes) !== inventory.get(name).sha256) {
        requireValue(linux && name === guiName && elfLoadImage(bytes) === elfLoadImage(referenceGui), 'Installed content differs from verified candidate: ' + name)
      }
      files.set(name, file)
    }
    return files
  }
  if (windows) {
    const install = path.join(scratch, 'installed')
    let files
    let uninstaller
    try {
      // NSIS requires the unquoted /D= destination to be the final argument.
      await run(artifact('installer-exe'), ['/S', '/D=' + install], { verbatim: true })
      uninstaller = await findOne(install, 'uninstall.exe')
      files = await verifyInstalled(install)
      await launch(files.get(guiName))
    } finally {
      if (!uninstaller && await exists(install)) {
        try { uninstaller = await findOne(install, 'uninstall.exe') } catch { /* Preserve installation failure. */ }
      }
      if (uninstaller) {
        await run(uninstaller, ['/S', '_?=' + install], { verbatim: true })
        if (files) {
          for (const file of files.values()) requireValue(!(await exists(file)), 'Uninstall left application content: ' + file)
        }
      }
    }
    return { target: manifest.target, checked: ['installer-exe'], launched: true, uninstalled: true }
  }
  if (mac) {
    const mount = path.join(scratch, 'mounted')
    const install = path.join(scratch, 'installed')
    await fs.mkdir(mount)
    await fs.mkdir(install)
    let attached = false
    try {
      await run('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, artifact('installer-dmg')])
      attached = true
      const appName = 'Clash Verge Adaptive.app'
      const app = path.join(install, appName)
      await fs.cp(path.join(mount, appName), app, { recursive: true, dereference: false })
      await run('codesign', ['--verify', '--deep', '--strict', app])
      const files = await verifyInstalled(app)
      await launch(files.get(guiName))
    } finally {
      if (attached) await run('hdiutil', ['detach', mount])
    }
    return { target: manifest.target, checked: ['installer-dmg'], launched: true }
  }
  for (const kind of ['installer-deb', 'installer-rpm']) {
    const extracted = path.join(scratch, kind)
    await fs.mkdir(extracted)
    if (kind === 'installer-deb') {
      await run('dpkg-deb', ['--extract', artifact(kind), extracted])
    } else {
      const archive = path.join(scratch, 'payload.cpio')
      const output = await fs.open(archive, 'w')
      try { await run('rpm2cpio', [artifact(kind)], { output: output.fd }) } finally { await output.close() }
      const input = await fs.open(archive, 'r')
      try { await run('cpio', ['-idm', '--no-absolute-filenames'], { cwd: extracted, input: input.fd }) } finally { await input.close() }
    }
    const files = await verifyInstalled(extracted)
    if (kind === 'installer-deb' && !manifest.target.startsWith('armv7-')) await launch(files.get(guiName))
  }
  return { target: manifest.target, checked: ['installer-deb', 'installer-rpm'], launched: !manifest.target.startsWith('armv7-') }
}
