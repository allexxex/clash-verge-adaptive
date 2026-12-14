import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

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
function run(command, args, { verbatim = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true, windowsVerbatimArguments: verbatim,
      stdio: ['ignore', 'inherit', 'inherit'],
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
// tauri-utils::platform::bundle_type reads a fixed-size format tag. Tauri
// stamps that tag in the installation copy only. Restore just that one tag
// in memory and verify the digest of the entire file, including all headers.
export function matchesBundleStamp(bytes, expected, kind) {
  const suffix = { 'installer-exe': 'NSS', 'installer-deb': 'DEB', 'installer-rpm': 'RPM' }[kind]
  if (!suffix) return false
  const marker = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_' + suffix)
  const restored = Buffer.from(bytes)
  for (let offset = bytes.indexOf(marker); offset !== -1; offset = bytes.indexOf(marker, offset + 1)) {
    restored.write('__TAURI_BUNDLE_TYPE_VAR_UNK', offset, 'ascii')
    if (hash(restored) === expected) return true
    marker.copy(restored, offset)
  }
  return false
}

/**
 * For disposable GitHub-hosted runners only. The caller verifies candidate provenance
 * and artifact digests first, supplies an empty temp directory, and cleans that directory.
 * launch must stop the GUI and all of its children before resolving or rejecting.
 */
export async function smokeInstall({ manifest, directory, temp, launch, upgradeData }) {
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
  async function verifyInstalled(root, kind) {
    const files = new Map()
    for (const name of names) {
      const file = await findOne(root, name)
      const bytes = await fs.readFile(file)
      if (hash(bytes) !== inventory.get(name).sha256) {
        requireValue(name === guiName && matchesBundleStamp(bytes, inventory.get(name).sha256, kind),
          'Installed content differs from verified candidate: ' + kind + ' ' + name + ' ' + hash(bytes))
        console.log('Exact GUI digest verified after restoring the Tauri format tag:', kind)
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
      const args = ['/S']
      let profile
      const sample = 'proxies: []\nrules:\n  - MATCH,DIRECT\n'
      if (upgradeData) {
        requireValue(manifest.target === 'x86_64-pc-windows-msvc' && path.isAbsolute(upgradeData), 'Expected a Windows x64 upgrade')
        const previous = path.join(scratch, 'previous.exe')
        execFileSync('curl.exe', [
          '--fail', '--location', '--silent', '--show-error', '--proto', '=https', '--proto-redir', '=https',
          '--retry', '3', '--max-time', '90', '--output', previous,
          'https://github.com/allexxex/clash-verge-adaptive/releases/download/v0.1.2/Clash.Verge.Adaptive_0.1.2_x64-setup.exe',
        ], { timeout: 180000 })
        requireValue(hash(await fs.readFile(previous)) === '7b84f532506d9be251098a5f74168dd92937259c3c9783470f4a471a5f02c10c',
          'Unexpected baseline installer digest')
        await run(previous, ['/S', '/D=' + install], { verbatim: true })
        await findOne(install, guiName)
        await findOne(install, coreName)
        profile = path.join(upgradeData, 'profiles', 'qa-preserved.yaml')
        await fs.mkdir(path.dirname(profile), { recursive: true })
        await fs.writeFile(profile, sample, { flag: 'wx' })
        args.push('/UPDATE')
      }
      await run(artifact('installer-exe'), [...args, '/D=' + install], { verbatim: true })
      uninstaller = await findOne(install, 'uninstall.exe')
      files = await verifyInstalled(install, 'installer-exe')
      await launch(files.get(guiName))
      if (profile) {
        requireValue(await fs.readFile(profile, 'utf8') === sample, 'Upgrade changed the existing profile')
        console.log('Verified Windows x64 upgrade from v0.1.2 and preserved the test profile after launch')
      }
    } finally {
      if (!uninstaller && await exists(install)) {
        try { uninstaller = await findOne(install, 'uninstall.exe') } catch { /* Preserve installation failure. */ }
      }
      if (uninstaller) {
        await run(uninstaller, ['/S', '_?=' + install], { verbatim: true })
        if (files) {
          // The elevated NSIS process may still be cleaning up when its
          // launcher returns. Verify absence without removing anything here.
          const deadline = Date.now() + 15000
          for (const file of files.values()) {
            while (await exists(file)) {
              requireValue(Date.now() < deadline, 'Uninstall left application content: ' + file)
              await delay(250)
            }
          }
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
      const files = await verifyInstalled(app, 'installer-dmg')
      await launch(files.get(guiName))
    } finally {
      if (attached) await run('hdiutil', ['detach', mount])
    }
    return { target: manifest.target, checked: ['installer-dmg'], launched: true }
  }
  const nativeLinux = !manifest.target.startsWith('armv7-')
  for (const kind of ['installer-deb', 'installer-rpm']) {
    const extracted = path.join(scratch, kind)
    await fs.mkdir(extracted)
    if (kind === 'installer-deb') {
      await run('dpkg-deb', ['--extract', artifact(kind), extracted])
    } else {
      // Verify the RPM header and payload with the package manager, then
      // extract directly with libarchive without installing as root.
      await run('rpm', ['-K', artifact(kind)])
      await run('rpm', ['-qp', '--queryformat', '%{NAME} %{VERSION} %{ARCH}\n', artifact(kind)])
      await run('bsdtar', ['-xf', artifact(kind), '-C', extracted])
    }
    const files = await verifyInstalled(extracted, kind)
    if (kind !== 'installer-deb' || !nativeLinux) continue

    const deb = artifact(kind)
    const pkg = execFileSync('dpkg-deb', ['-f', deb, 'Package'], { encoding: 'utf8' }).trim()
    requireValue(pkg === 'clash-verge-adaptive', 'Unexpected DEB package identity: ' + pkg)
    const installed = new Map()
    for (const [name, file] of files) {
      const location = path.resolve('/', path.relative(extracted, file))
      requireValue(location.startsWith('/usr/') && !await exists(location), 'Unexpected or occupied package path: ' + location)
      installed.set(name, location)
    }
    requireValue(installed.get(guiName) === '/usr/bin/' + guiName, 'Unexpected application binary location')
    await run('sudo', ['-n', 'apt-get', 'install', '-y', '--no-install-recommends', '--no-remove', deb])
    try {
      for (const [name, file] of files) {
        const onDisk = await fs.readFile(installed.get(name))
        requireValue(hash(onDisk) === hash(await fs.readFile(file)), 'DEB installation changed ' + name)
      }
      await launch(installed.get(guiName))
    } finally {
      await run('sudo', ['-n', 'dpkg', '--purge', pkg])
      for (const file of installed.values()) requireValue(!await exists(file), 'DEB removal left ' + file)
    }
  }
  return { target: manifest.target, checked: ['installer-deb', 'installer-rpm'], launched: nativeLinux, debPurged: nativeLinux }
}
