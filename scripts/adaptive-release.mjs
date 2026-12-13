import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyExtra } from './adaptive-extra.mjs'

export const targets = {
  'x86_64-pc-windows-msvc': { os: 'windows', arch: 'amd64', label: 'windows-x64' },
  'aarch64-pc-windows-msvc': { os: 'windows', arch: 'arm64', label: 'windows-arm64' },
  'x86_64-apple-darwin': { os: 'darwin', arch: 'amd64', label: 'macos-x64' },
  'aarch64-apple-darwin': { os: 'darwin', arch: 'arm64', label: 'macos-arm64' },
  'x86_64-unknown-linux-gnu': { os: 'linux', arch: 'amd64', label: 'linux-x64' },
  'aarch64-unknown-linux-gnu': { os: 'linux', arch: 'arm64', label: 'linux-arm64' },
  'armv7-unknown-linux-gnueabihf': { os: 'linux', arch: 'arm', label: 'linux-armv7' },
}
export const resourceNames = ['Country.mmdb', 'ASN.mmdb', 'geoip.dat', 'geosite.dat']
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const product = 'Clash Verge Adaptive'
const binary = 'clash-verge-adaptive'

function requireValue(condition, message) {
  if (!condition) throw new Error(message)
}
export function targetInfo(target) {
  requireValue(Object.hasOwn(targets, target), 'Unsupported release target')
  return targets[target]
}
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}
async function digest(file) { return sha256(await fs.readFile(file)) }
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repository, stdio: 'inherit', ...options })
  if (result.error) throw result.error
  requireValue(result.status === 0, command + ' failed with status ' + result.status)
}
function sourceCommit() {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' })
  requireValue(result.status === 0 && /^[a-f0-9]{40}$/.test(result.stdout.trim()), 'Source commit unavailable')
  return result.stdout.trim()
}
async function version() {
  const pkg = JSON.parse(await fs.readFile(path.join(repository, 'package.json')))
  const tauri = JSON.parse(await fs.readFile(path.join(repository, 'src-tauri/tauri.conf.json')))
  requireValue(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(pkg.version), 'Invalid release version')
  requireValue(pkg.version === tauri.version, 'Frontend and application versions differ')
  return pkg.version
}
export function binaryArchitecture(bytes) {
  if (bytes.length >= 64 && bytes.subarray(0, 2).toString() === 'MZ') {
    const offset = bytes.readUInt32LE(60)
    requireValue(offset + 6 <= bytes.length && bytes.readUInt32LE(offset) === 0x4550, 'Invalid PE image')
    return { 0x8664: 'amd64', 0xaa64: 'arm64' }[bytes.readUInt16LE(offset + 4)]
  }
  if (bytes.length >= 20 && bytes.subarray(0, 4).equals(Buffer.from([0x7f, 69, 76, 70]))) {
    requireValue(bytes[5] === 1, 'Only little-endian ELF is supported')
    return { 62: 'amd64', 183: 'arm64', 40: 'arm' }[bytes.readUInt16LE(18)]
  }
  if (bytes.length >= 8 && bytes.readUInt32LE(0) === 0xfeedfacf) {
    return { 0x01000007: 'amd64', 0x0100000c: 'arm64' }[bytes.readUInt32LE(4)]
  }
  throw new Error('Unrecognized executable format')
}
async function checkArchitecture(file, arch) {
  requireValue(binaryArchitecture(await fs.readFile(file)) === arch, 'Wrong architecture: ' + path.basename(file))
}
function parseMachO(bytes) {
  requireValue(bytes.length >= 32 && bytes.readUInt32LE(0) === 0xfeedfacf, 'Expected a 64-bit little-endian Mach-O')
  const count = bytes.readUInt32LE(16)
  const commandEnd = 32 + bytes.readUInt32LE(20)
  requireValue(commandEnd <= bytes.length && count <= (commandEnd - 32) / 8, 'Invalid Mach-O command bounds')
  const header = Buffer.from(bytes.subarray(0, 32))
  header.fill(0, 16, 24)
  const commands = []
  let signature
  let linkedit
  let offset = 32
  function uint64(position) {
    const value = bytes.readBigUInt64LE(position)
    requireValue(value <= BigInt(Number.MAX_SAFE_INTEGER), 'Mach-O value exceeds safe bounds')
    return Number(value)
  }
  for (let index = 0; index < count; index++) {
    requireValue(offset + 8 <= commandEnd, 'Truncated Mach-O load command')
    const kind = bytes.readUInt32LE(offset)
    const size = bytes.readUInt32LE(offset + 4)
    requireValue(size >= 8 && size % 8 === 0 && offset + size <= commandEnd, 'Invalid Mach-O load command size')
    const command = Buffer.from(bytes.subarray(offset, offset + size))
    if (kind === 0x1d) {
      requireValue(!signature && size === 16, 'Invalid Mach-O code signature command')
      signature = { offset: bytes.readUInt32LE(offset + 8), size: bytes.readUInt32LE(offset + 12) }
      requireValue(signature.size > 0 && signature.offset >= commandEnd && signature.offset + signature.size === bytes.length, 'Invalid Mach-O signature bounds')
    } else {
      if (kind === 0x19) {
        requireValue(size >= 72, 'Truncated Mach-O segment')
        const sectionCount = bytes.readUInt32LE(offset + 64)
        requireValue(size === 72 + 80 * sectionCount, 'Invalid Mach-O section count')
        const fileOffset = uint64(offset + 40)
        const fileSize = uint64(offset + 48)
        requireValue(fileOffset <= bytes.length && fileSize <= bytes.length - fileOffset, 'Invalid Mach-O segment bounds')
        for (let section = offset + 72; section < offset + size; section += 80) {
          const sectionSize = uint64(section + 40)
          const sectionOffset = bytes.readUInt32LE(section + 48)
          const type = bytes.readUInt32LE(section + 64) & 0xff
          if (sectionSize && ![1, 12, 18].includes(type)) {
            requireValue(sectionOffset >= commandEnd && sectionOffset >= fileOffset && sectionOffset <= fileOffset + fileSize && sectionSize <= fileOffset + fileSize - sectionOffset, 'Invalid Mach-O section bounds')
          }
        }
        if (bytes.subarray(offset + 8, offset + 24).toString().replace(/\0+$/, '') === '__LINKEDIT') {
          const virtualSize = uint64(offset + 32)
          requireValue(!linkedit && sectionCount === 0 && fileOffset >= commandEnd && fileOffset + fileSize === bytes.length, 'Invalid Mach-O LINKEDIT bounds')
          requireValue(bytes.readUInt32LE(offset + 56) === 1 && bytes.readUInt32LE(offset + 60) === 1, 'Expected read-only Mach-O LINKEDIT')
          requireValue(virtualSize >= fileSize && virtualSize <= Math.ceil(fileSize / 16384) * 16384, 'Invalid Mach-O LINKEDIT virtual size')
          linkedit = { offset: fileOffset, size: fileSize }
          // codesign resizes this read-only segment to include its replacement signature.
          command.fill(0, 32, 40)
          command.fill(0, 48, 56)
        }
      }
      commands.push(command)
    }
    offset += size
  }
  requireValue(offset === commandEnd && linkedit, 'Incomplete Mach-O load commands')
  if (signature) requireValue(signature.offset >= linkedit.offset, 'Mach-O signature is outside LINKEDIT')
  return { header, commands: Buffer.concat(commands), commandEnd, contentEnd: signature?.offset ?? bytes.length }
}
export function assertEquivalentMachO(compiled, bundled) {
  const before = parseMachO(compiled)
  const after = parseMachO(bundled)
  requireValue(before.header.equals(after.header) && before.commands.equals(after.commands), 'Bundled Mach-O load commands differ from the compiled core')
  // The Go linker aligns LINKEDIT to 16 bytes before signing. No payload moves are allowed.
  requireValue(before.contentEnd === after.contentEnd, 'Bundled Mach-O payload length differs from the compiled core')
  const payloadStart = Math.max(before.commandEnd, after.commandEnd)
  const shorterHeader = before.commandEnd < after.commandEnd ? compiled : bundled
  requireValue(shorterHeader.subarray(Math.min(before.commandEnd, after.commandEnd), payloadStart).every(byte => byte === 0), 'Code signature overwrites Mach-O content')
  requireValue(compiled.subarray(payloadStart, before.contentEnd).equals(bundled.subarray(payloadStart, after.contentEnd)), 'Bundled Mach-O payload differs from the compiled core')
}
function goBuildId(file) {
  const result = spawnSync('go', ['tool', 'buildid', file], { encoding: 'utf8' })
  const id = result.stdout?.trim()
  requireValue(result.status === 0 && typeof id === 'string' && /^[A-Za-z0-9_/-]{20,512}$/.test(id), 'Go core build ID unavailable')
  return id
}
async function lockedResources() {
  const rows = JSON.parse(await fs.readFile(path.join(repository, 'scripts/adaptive-release-resources.json')))
  requireValue(rows.schema === 1 && Array.isArray(rows.files), 'Invalid resource lock')
  requireValue(rows.files.length === resourceNames.length, 'Incomplete resource lock')
  requireValue(new Set(rows.files.map(row => row.name)).size === resourceNames.length, 'Duplicate resource')
  for (const row of rows.files) {
    requireValue(resourceNames.includes(row.name) && /^[a-f0-9]{64}$/.test(row.sha256), 'Invalid locked resource')
    const url = new URL(row.url)
    requireValue(url.protocol === 'https:' && !url.username && !url.password, 'Resources require public HTTPS URLs')
  }
  return rows.files
}
async function prepare(target) {
  const info = targetInfo(target)
  const resources = path.join(repository, 'src-tauri/resources')
  await fs.mkdir(resources, { recursive: true })
  for (const row of await lockedResources()) {
    const destination = path.join(resources, row.name)
    let present = false
    try { present = await digest(destination) === row.sha256 } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (present) continue
    const response = await fetch(row.url, { signal: AbortSignal.timeout(120000) })
    requireValue(response.ok, 'Resource download failed: ' + row.name + ' HTTP ' + response.status)
    const bytes = Buffer.from(await response.arrayBuffer())
    requireValue(bytes.length < 100 * 1024 * 1024 && sha256(bytes) === row.sha256, 'Resource checksum mismatch: ' + row.name)
    await fs.writeFile(destination, bytes)
  }
  if (info.os === 'darwin') {
    for (const name of ['set_dns.sh', 'unset_dns.sh']) {
      await fs.copyFile(path.join(repository, 'scripts', name), path.join(resources, name))
      await fs.chmod(path.join(resources, name), 0o755)
    }
  }
  for (const name of ['BUILD-RESOURCE-NOTICES.md', 'BUILD-LICENSE-META-RULES.txt', 'BUILD-LICENSE-CC-BY-SA-4.0.txt']) {
    await fs.copyFile(path.join(repository, 'docs', name), path.join(resources, name))
  }
  await fs.copyFile(path.join(repository, 'LICENSE'), path.join(resources, 'LICENSE-Clash-Verge.txt'))
  await fs.copyFile(path.join(repository, 'core/LICENSE'), path.join(resources, 'LICENSE-Mihomo.txt'))
  const sidecar = path.join(repository, 'src-tauri/sidecar')
  await fs.mkdir(sidecar, { recursive: true })
  const destination = path.join(sidecar, 'verge-mihomo-adaptive-' + target + (info.os === 'windows' ? '.exe' : ''))
  const releaseVersion = await version()
  run('go', ['build', '-mod=readonly', '-trimpath', '-buildvcs=false', '-tags', 'with_gvisor',
    '-ldflags', '-s -w -X github.com/metacubex/mihomo/constant.Version=' + releaseVersion,
    '-o', destination, '.'], {
    cwd: path.join(repository, 'core'),
    env: { ...process.env, CGO_ENABLED: '0', GOOS: info.os, GOARCH: info.arch, GOARM: info.arch === 'arm' ? '7' : '', GOTOOLCHAIN: 'local' },
  })
  await checkArchitecture(destination, info.arch)
  console.log('Prepared verified resources and local adaptive core for ' + target)
}
async function filesBelow(root) {
  const files = []
  async function visit(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) await visit(absolute)
      else files.push(absolute)
    }
  }
  await visit(root)
  return files
}
function executableName(info) { return binary + (info.os === 'windows' ? '.exe' : '') }
function coreName(info) { return 'verge-mihomo-adaptive' + (info.os === 'windows' ? '.exe' : '') }
function artifactKinds(info) {
  if (info.os === 'windows') return ['installer-exe', 'portable-zip']
  if (info.os === 'darwin') return ['installer-dmg', 'portable-tar.gz']
  return ['installer-deb', 'installer-rpm', 'portable-tar.gz']
}
function portablePaths(target, releaseVersion) {
  const info = targetInfo(target)
  const root = 'Clash-Verge-Adaptive_' + releaseVersion + '_' + info.label
  const executableDirectory = info.os === 'darwin' ? root + '/' + product + '.app/Contents/MacOS' : info.os === 'linux' ? root + '/bin' : root
  const resources = info.os === 'darwin' ? root + '/' + product + '.app/Contents/Resources/resources' : info.os === 'linux' ? root + '/lib/' + product + '/resources' : root + '/resources'
  return [executableDirectory + '/' + executableName(info), executableDirectory + '/' + coreName(info), ...resourceNames.map(name => resources + '/' + name), (info.os === 'linux' ? executableDirectory : root) + '/portable.flag']
}
async function makePackage(target) {
  const info = targetInfo(target)
  const releaseVersion = await version()
  const commit = sourceCommit()
  const cargoRoot = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(repository, 'target')
  const built = path.join(cargoRoot, target, 'release')
  const bundled = path.join(built, 'bundle')
  const output = path.join(repository, 'dist-release', target)
  await fs.mkdir(output, { recursive: true })
  const stem = 'Clash-Verge-Adaptive_' + releaseVersion + '_' + info.label
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), 'clash-verge-adaptive-package-'))
  const portableRoot = path.join(staging, stem)
  await fs.mkdir(portableRoot)
  let program
  let core
  let resources
  if (info.os === 'darwin') {
    const sourceApp = path.join(bundled, 'macos', product + '.app')
    const app = path.join(portableRoot, product + '.app')
    await fs.cp(sourceApp, app, { recursive: true, dereference: false })
    program = path.join(app, 'Contents/MacOS', executableName(info))
    core = path.join(app, 'Contents/MacOS', coreName(info))
    resources = path.join(app, 'Contents/Resources/resources')
  } else {
    const binDirectory = info.os === 'linux' ? path.join(portableRoot, 'bin') : portableRoot
    resources = info.os === 'linux' ? path.join(portableRoot, 'lib', product, 'resources') : path.join(portableRoot, 'resources')
    await fs.mkdir(binDirectory, { recursive: true })
    await fs.mkdir(resources, { recursive: true })
    program = path.join(binDirectory, executableName(info))
    core = path.join(binDirectory, coreName(info))
    await fs.copyFile(path.join(built, executableName(info)), program)
    await fs.copyFile(path.join(repository, 'src-tauri/sidecar', 'verge-mihomo-adaptive-' + target + (info.os === 'windows' ? '.exe' : '')), core)
    for (const name of [...resourceNames, 'BUILD-RESOURCE-NOTICES.md', 'BUILD-LICENSE-META-RULES.txt', 'BUILD-LICENSE-CC-BY-SA-4.0.txt']) {
      await fs.copyFile(path.join(repository, 'src-tauri/resources', name), path.join(resources, name))
    }
    if (info.os !== 'windows') {
      await fs.chmod(program, 0o755)
      await fs.chmod(core, 0o755)
    }
  }
  await checkArchitecture(program, info.arch)
  await checkArchitecture(core, info.arch)
  const expectedCore = path.join(repository, 'src-tauri/sidecar', 'verge-mihomo-adaptive-' + target + (info.os === 'windows' ? '.exe' : ''))
  const coreSourceSha256 = await digest(expectedCore)
  let coreBuildId
  if (info.os === 'darwin') {
    assertEquivalentMachO(await fs.readFile(expectedCore), await fs.readFile(core))
    coreBuildId = goBuildId(expectedCore)
    requireValue(goBuildId(core) === coreBuildId, 'Bundled Go core build ID differs from the compiled core')
    run('codesign', ['--verify', '--strict', core])
  } else {
    requireValue(await digest(core) === coreSourceSha256, 'Bundled core differs from the compiled core')
  }
  const resourceLock = await lockedResources()
  for (const row of resourceLock) requireValue(await digest(path.join(resources, row.name)) === row.sha256, 'Bundled resource mismatch: ' + row.name)
  const portableFlag = path.join(info.os === 'linux' ? path.dirname(program) : portableRoot, 'portable.flag')
  await fs.writeFile(portableFlag, '')
  await fs.copyFile(path.join(repository, 'LICENSE'), path.join(portableRoot, 'LICENSE-Clash-Verge.txt'))
  await fs.copyFile(path.join(repository, 'core/LICENSE'), path.join(portableRoot, 'LICENSE-Mihomo.txt'))
  await fs.copyFile(path.join(repository, 'docs/BUILD-AND-RELEASE.md'), path.join(portableRoot, 'BUILD-AND-RELEASE.md'))
  await fs.writeFile(path.join(portableRoot, 'RESOURCE-SOURCES.json'), JSON.stringify(resourceLock, null, 2) + '\n')
  if (info.os === 'linux') {
    const launcher = '#!/bin/sh\nset -eu\nroot=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\napp="$root/bin/clash-verge-adaptive"\nmissing=$(ldd "$app" 2>&1) || { printf "%s\\n" "$missing" >&2; exit 1; }\nif printf "%s\\n" "$missing" | grep -q "not found"; then\n  printf "%s\\n" "Install the missing GTK/WebKit system libraries before starting:" "$missing" >&2\n  exit 1\nfi\nexec "$app" "$@"\n'
    await fs.writeFile(path.join(portableRoot, 'start.sh'), launcher, { mode: 0o755 })
  }
  const requiredFiles = []
  for (const file of [program, core, ...resourceNames.map(name => path.join(resources, name)), portableFlag]) {
    requiredFiles.push({ path: path.relative(staging, file).split(path.sep).join('/'), sha256: await digest(file) })
  }
  const artifacts = []
  const extensions = info.os === 'windows' ? ['exe'] : info.os === 'darwin' ? ['dmg'] : ['deb', 'rpm']
  const bundleFiles = await filesBelow(bundled)
  for (const ext of extensions) {
    const matches = bundleFiles.filter(file => file.endsWith('.' + ext) && !file.includes('.app' + path.sep))
    requireValue(matches.length === 1, 'Expected exactly one .' + ext + ' installer, found ' + matches.length)
    const name = stem + (ext === 'exe' ? '-setup' : '') + '.' + ext
    const destination = path.join(output, name)
    await fs.copyFile(matches[0], destination)
    artifacts.push({ name, kind: 'installer-' + ext, sha256: await digest(destination), size: (await fs.stat(destination)).size })
  }
  const portableName = stem + '-portable.' + (info.os === 'windows' ? 'zip' : 'tar.gz')
  const portableFile = path.join(output, portableName)
  if (info.os === 'windows') {
    const { default: AdmZip } = await import('adm-zip')
    const zip = new AdmZip()
    zip.addLocalFolder(portableRoot, stem)
    zip.writeZip(portableFile)
  } else {
    const tar = await import('tar')
    await tar.create({ file: portableFile, cwd: staging, gzip: true, portable: true }, [stem])
  }
  artifacts.push({ name: portableName, kind: info.os === 'windows' ? 'portable-zip' : 'portable-tar.gz', sha256: await digest(portableFile), size: (await fs.stat(portableFile)).size })
  const manifest = { schema: 1, target, version: releaseVersion, sourceCommit: commit, appArchitecture: info.arch, coreArchitecture: info.arch, coreSourceSha256, coreBuildId, coreSha256: await digest(core), artifacts, requiredFiles }
  await fs.writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  await verifyTarget(output, manifest, releaseVersion, commit)
  console.log('Packaged and verified ' + target + ' in ' + output)
}
export function validateManifest(manifest, expectedTarget, expectedVersion, expectedCommit) {
  const info = targetInfo(expectedTarget)
  requireValue(manifest.schema === 1 && manifest.target === expectedTarget, 'Wrong manifest target')
  requireValue(manifest.version === expectedVersion && manifest.sourceCommit === expectedCommit, 'Build identity mismatch')
  requireValue(manifest.appArchitecture === info.arch && manifest.coreArchitecture === info.arch, 'Architecture mismatch')
  requireValue(/^[a-f0-9]{64}$/.test(manifest.coreSha256), 'Invalid core digest')
  requireValue(/^[a-f0-9]{64}$/.test(manifest.coreSourceSha256), 'Invalid compiled core digest')
  if (info.os === 'darwin') requireValue(typeof manifest.coreBuildId === 'string' && /^[A-Za-z0-9_/-]{20,512}$/.test(manifest.coreBuildId), 'Missing Go core build ID')
  else requireValue(manifest.coreSha256 === manifest.coreSourceSha256, 'Compiled core digest mismatch')
  const kinds = artifactKinds(info)
  requireValue(Array.isArray(manifest.artifacts) && manifest.artifacts.length === kinds.length, 'Incomplete artifact set')
  requireValue(new Set(manifest.artifacts.map(row => row.kind)).size === kinds.length, 'Duplicate artifact kind')
  for (const row of manifest.artifacts) {
    const suffix = row.kind === 'installer-exe' ? '-setup.exe' : row.kind.startsWith('installer-') ? '.' + row.kind.slice('installer-'.length) : '-portable.' + row.kind.slice('portable-'.length)
    requireValue(kinds.includes(row.kind) && row.name === 'Clash-Verge-Adaptive_' + expectedVersion + '_' + info.label + suffix, 'Unexpected artifact')
    requireValue(/^[a-f0-9]{64}$/.test(row.sha256) && Number.isSafeInteger(row.size) && row.size > 0, 'Invalid artifact metadata')
  }
  requireValue(Array.isArray(manifest.requiredFiles) && manifest.requiredFiles.length === resourceNames.length + 3, 'Incomplete portable inventory')
  const expectedPaths = new Set(portablePaths(expectedTarget, expectedVersion))
  for (const row of manifest.requiredFiles) {
    requireValue(expectedPaths.delete(row.path) && /^[a-f0-9]{64}$/.test(row.sha256), 'Invalid portable inventory')
    if (row.path.endsWith('/' + coreName(info))) requireValue(row.sha256 === manifest.coreSha256, 'Portable core digest mismatch')
  }
  requireValue(expectedPaths.size === 0, 'Incomplete portable inventory')
}
async function verifyPortable(archive, manifest) {
  const expected = new Map(manifest.requiredFiles.map(row => [row.path, row.sha256]))
  const info = targetInfo(manifest.target)
  const seen = new Set()
  function accept(name, bytes) {
    requireValue(!name.startsWith('/') && !name.includes('\\') && !name.split('/').includes('..'), 'Unsafe archive path')
    if (!expected.has(name)) return
    requireValue(!seen.has(name) && sha256(bytes) === expected.get(name), 'Portable content mismatch: ' + name)
    if (name.endsWith('/' + executableName(info)) || name.endsWith('/' + coreName(info))) {
      requireValue(binaryArchitecture(bytes) === info.arch, 'Wrong portable executable architecture')
    }
    seen.add(name)
  }
  if (archive.endsWith('.zip')) {
    const { default: AdmZip } = await import('adm-zip')
    for (const entry of new AdmZip(archive).getEntries()) if (!entry.isDirectory) accept(entry.entryName, entry.getData())
  } else {
    const tar = await import('tar')
    await tar.t({ file: archive, async onEntry(entry) {
      if (!expected.has(entry.path)) return
      requireValue(entry.type === 'File', 'Required portable file is not a regular file')
      accept(entry.path, Buffer.from(await entry.bytes()))
    } })
  }
  requireValue(seen.size === expected.size, 'Portable archive is missing required files')
}
export async function verifyTarget(directory, manifest, expectedVersion, expectedCommit) {
  validateManifest(manifest, manifest.target, expectedVersion, expectedCommit)
  for (const row of manifest.artifacts) {
    const file = path.join(directory, row.name)
    requireValue((await fs.stat(file)).size === row.size && await digest(file) === row.sha256, 'Artifact checksum mismatch: ' + row.name)
    if (row.kind.startsWith('portable-')) await verifyPortable(file, manifest)
  }
}
async function verifyAll(directory) {
  const expectedVersion = await version()
  const expectedCommit = sourceCommit()
  const checksumLines = []
  for (const target of Object.keys(targets)) {
    const targetDirectory = path.join(directory, target)
    const manifest = JSON.parse(await fs.readFile(path.join(targetDirectory, 'manifest.json')))
    validateManifest(manifest, target, expectedVersion, expectedCommit)
    await verifyTarget(targetDirectory, manifest, expectedVersion, expectedCommit)
    const extra = await verifyExtra(targetDirectory, manifest)
    if (extra) checksumLines.push(extra.sha256 + '  ' + extra.name)
    for (const row of manifest.artifacts) checksumLines.push(row.sha256 + '  ' + row.name)
  }
  await fs.writeFile(path.join(directory, 'SHA256SUMS.txt'), checksumLines.sort().join('\n') + '\n')
  console.log('All seven target artifact sets match this source commit and version')
}
async function main() {
  const [command, argument] = process.argv.slice(2)
  if (command === 'prepare') await prepare(argument)
  else if (command === 'package') await makePackage(argument)
  else if (command === 'verify') await verifyAll(path.resolve(argument || path.join(repository, 'dist-release')))
  else throw new Error('Usage: adaptive-release.mjs prepare|package <target> OR verify <artifact-directory>')
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
