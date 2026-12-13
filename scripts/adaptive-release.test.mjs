import assert from 'node:assert/strict'
import { test } from 'node:test'
import { binaryArchitecture, sha256, targetInfo, targets, validateManifest } from './adaptive-release.mjs'

function sample() {
  return {
    schema: 1, target: 'aarch64-pc-windows-msvc', version: '2.6.0-adaptive.1', sourceCommit: 'a'.repeat(40),
    appArchitecture: 'arm64', coreArchitecture: 'arm64', coreSha256: 'b'.repeat(64),
    artifacts: [
      { name: 'Clash-Verge-Adaptive_2.6.0-adaptive.1_windows-arm64-setup.exe', kind: 'installer-exe', sha256: 'b'.repeat(64), size: 100 },
      { name: 'Clash-Verge-Adaptive_2.6.0-adaptive.1_windows-arm64-portable.zip', kind: 'portable-zip', sha256: 'c'.repeat(64), size: 200 },
    ],
    requiredFiles: ['clash-verge-adaptive.exe', 'verge-mihomo-adaptive.exe', 'resources/Country.mmdb', 'resources/ASN.mmdb', 'resources/geoip.dat', 'resources/geosite.dat', 'portable.flag'].map(file => ({
      path: 'Clash-Verge-Adaptive_2.6.0-adaptive.1_windows-arm64/' + file,
      sha256: (file === 'verge-mihomo-adaptive.exe' ? 'b' : 'd').repeat(64),
    })),
  }
}
function validate(value) { validateManifest(value, 'aarch64-pc-windows-msvc', '2.6.0-adaptive.1', 'a'.repeat(40)) }

test('publication rejects missing, duplicated, mixed-revision and wrongly targeted assets', () => {
  validate(sample())
  for (const mutate of [
    m => m.artifacts.pop(),
    m => { m.artifacts[1].kind = m.artifacts[0].kind },
    m => { m.target = 'x86_64-pc-windows-msvc' },
    m => { m.coreArchitecture = 'amd64' },
    m => { m.sourceCommit = 'c'.repeat(40) },
    m => { m.version = '2.7.0' },
    m => { m.artifacts[0].name = '../wrong.exe' },
    m => { m.requiredFiles[0].path = 'bundle/../../escape' },
    m => { m.requiredFiles.pop() },
    m => { m.requiredFiles[0] = m.requiredFiles[1] },
    m => { m.requiredFiles[1].sha256 = 'e'.repeat(64) },
  ]) {
    const value = sample()
    mutate(value)
    assert.throws(() => validate(value))
  }
})
test('PE, ELF and Mach-O headers distinguish every supported CPU architecture', () => {
  for (const [machine, expected] of [[0x8664, 'amd64'], [0xaa64, 'arm64']]) {
    const pe = Buffer.alloc(100)
    pe.write('MZ')
    pe.writeUInt32LE(64, 60)
    pe.writeUInt32LE(0x4550, 64)
    pe.writeUInt16LE(machine, 68)
    assert.equal(binaryArchitecture(pe), expected)
  }
  for (const [machine, expected] of [[62, 'amd64'], [183, 'arm64'], [40, 'arm']]) {
    const elf = Buffer.alloc(64)
    Buffer.from([0x7f, 69, 76, 70]).copy(elf)
    elf[5] = 1
    elf.writeUInt16LE(machine, 18)
    assert.equal(binaryArchitecture(elf), expected)
  }
  for (const [machine, expected] of [[0x01000007, 'amd64'], [0x0100000c, 'arm64']]) {
    const mach = Buffer.alloc(64)
    mach.writeUInt32LE(0xfeedfacf)
    mach.writeUInt32LE(machine, 4)
    assert.equal(binaryArchitecture(mach), expected)
  }
  assert.throws(() => binaryArchitecture(Buffer.from('not an executable')))
})
test('the release target list is closed and checksums cover the full bytes', () => {
  assert.equal(Object.keys(targets).length, 7)
  assert.throws(() => targetInfo('__proto__'))
  assert.throws(() => targetInfo('i686-pc-windows-msvc'))
  assert.notEqual(sha256(Buffer.from('payload')), sha256(Buffer.from('payload\0')))
})


for (const archiveType of ['zip', 'tar.gz']) {
  test('verification reopens ' + archiveType + ' and rejects content tampering', async () => {
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const { verifyTarget } = await import('./adaptive-release.mjs')
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'adaptive-archive-test-'))
    try {
      const manifest = sample()
      const payloads = new Map()
      const pe = Buffer.alloc(100)
      pe.write('MZ')
      pe.writeUInt32LE(64, 60)
      pe.writeUInt32LE(0x4550, 64)
      pe.writeUInt16LE(0xaa64, 68)
      for (const row of manifest.requiredFiles) {
        const bytes = row.path.endsWith('.exe') ? pe : Buffer.from('synthetic test resource')
        payloads.set(row.path, bytes)
        row.sha256 = sha256(bytes)
      }
      manifest.coreSha256 = sha256(pe)
      if (archiveType === 'tar.gz') {
        manifest.target = 'aarch64-apple-darwin'
        const root = 'Clash-Verge-Adaptive_2.6.0-adaptive.1_macos-arm64'
        const mac = Buffer.alloc(64)
        mac.writeUInt32LE(0xfeedfacf)
        mac.writeUInt32LE(0x0100000c, 4)
        payloads.clear()
        for (const row of manifest.requiredFiles) {
          let name = row.path.split('/').slice(1).join('/')
          if (name.endsWith('.exe')) name = 'Clash Verge Adaptive.app/Contents/MacOS/' + name.slice(0, -4)
          else if (name.startsWith('resources/')) name = 'Clash Verge Adaptive.app/Contents/Resources/' + name
          row.path = root + '/' + name
          const bytes = name.includes('/MacOS/') ? mac : Buffer.from('synthetic test resource')
          row.sha256 = sha256(bytes)
          payloads.set(row.path, bytes)
        }
        manifest.coreSha256 = sha256(mac)
        manifest.artifacts = [
          { name: root + '.dmg', kind: 'installer-dmg' },
          { name: root + '-portable.tar.gz', kind: 'portable-tar.gz' },
        ]
      }
      const portable = manifest.artifacts[1]
      const archive = path.join(directory, portable.name)
      if (archiveType === 'zip') {
        const { default: AdmZip } = await import('adm-zip')
        const zip = new AdmZip()
        for (const [name, bytes] of payloads) zip.addFile(name, bytes)
        zip.writeZip(archive)
      } else {
        const staging = path.join(directory, 'staging')
        for (const [name, bytes] of payloads) {
          const file = path.join(staging, name)
          await fs.mkdir(path.dirname(file), { recursive: true })
          await fs.writeFile(file, bytes)
        }
        const tar = await import('tar')
        await tar.create({ file: archive, gzip: true, cwd: staging }, [...payloads.keys()])
      }
      const installer = path.join(directory, manifest.artifacts[0].name)
      await fs.writeFile(installer, 'synthetic installer fixture')
      for (const row of manifest.artifacts) {
        const bytes = await fs.readFile(path.join(directory, row.name))
        row.sha256 = sha256(bytes)
        row.size = bytes.length
      }
      await verifyTarget(directory, manifest, manifest.version, manifest.sourceCommit)
      manifest.requiredFiles[0].sha256 = 'f'.repeat(64)
      await assert.rejects(verifyTarget(directory, manifest, manifest.version, manifest.sourceCommit), /Portable content mismatch/)
      manifest.requiredFiles[0].sha256 = sha256([...payloads.values()][0])
      await fs.appendFile(archive, 'tampered')
      await assert.rejects(verifyTarget(directory, manifest, manifest.version, manifest.sourceCommit), /Artifact checksum mismatch/)
    } finally {
      assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()))
      assert.ok(path.basename(directory).startsWith('adaptive-archive-test-'))
      await fs.rm(directory, { recursive: true })
    }
  })
}

