import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertEquivalentMachO, binaryArchitecture, sha256, targetInfo, targets, validateManifest } from './adaptive-release.mjs'

test('installed GUI may differ only by a single matching Tauri format tag', async () => {
  const { matchesBundleStamp } = await import('./adaptive-smoke-install.mjs')
  const expected = sha256(Buffer.from('before__TAURI_BUNDLE_TYPE_VAR_UNKafter'))
  for (const [kind, stamp] of [['installer-exe', 'NSS'], ['installer-deb', 'DEB'], ['installer-rpm', 'RPM']]) {
    const bytes = Buffer.from('before__TAURI_BUNDLE_TYPE_VAR_' + stamp + 'after')
    const copy = Buffer.from(bytes)
    assert(matchesBundleStamp(bytes, expected, kind))
    assert.deepEqual(bytes, copy)
    assert(!matchesBundleStamp(bytes, expected, 'installer-dmg'))
    assert(!matchesBundleStamp(bytes, expected, stamp === 'RPM' ? 'installer-deb' : 'installer-rpm'))
    bytes[0] ^= 1
    assert(!matchesBundleStamp(bytes, expected, kind))
  }
})

function sample() {
  return {
    schema: 1, target: 'aarch64-pc-windows-msvc', version: '2.6.0-adaptive.1', sourceCommit: 'a'.repeat(40),
    appArchitecture: 'arm64', coreArchitecture: 'arm64', coreSha256: 'b'.repeat(64), coreSourceSha256: 'b'.repeat(64),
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
    m => { m.coreSourceSha256 = 'e'.repeat(64) },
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

function machoFixture(signatureSize = 0) {
  const bytes = Buffer.alloc(768 + signatureSize)
  bytes.writeUInt32LE(0xfeedfacf, 0)
  bytes.writeUInt32LE(0x0100000c, 4)
  bytes.writeUInt32LE(2, 12)
  bytes.writeUInt32LE(signatureSize ? 3 : 2, 16)
  bytes.writeUInt32LE(signatureSize ? 240 : 224, 20)
  function segment(offset, name, fileOffset, fileSize, sections) {
    bytes.writeUInt32LE(0x19, offset)
    bytes.writeUInt32LE(72 + 80 * sections, offset + 4)
    bytes.write(name, offset + 8)
    bytes.writeBigUInt64LE(BigInt(fileOffset), offset + 24)
    bytes.writeBigUInt64LE(BigInt(fileSize), offset + 32)
    bytes.writeBigUInt64LE(BigInt(fileOffset), offset + 40)
    bytes.writeBigUInt64LE(BigInt(fileSize), offset + 48)
    bytes.writeUInt32LE(name === '__LINKEDIT' ? 1 : 5, offset + 56)
    bytes.writeUInt32LE(name === '__LINKEDIT' ? 1 : 5, offset + 60)
    bytes.writeUInt32LE(sections, offset + 64)
  }
  segment(32, '__TEXT', 0, 512, 1)
  bytes.write('__text', 104)
  bytes.write('__TEXT', 120)
  bytes.writeBigUInt64LE(320n, 136)
  bytes.writeBigUInt64LE(128n, 144)
  bytes.writeUInt32LE(320, 152)
  segment(184, '__LINKEDIT', 512, 256 + signatureSize, 0)
  bytes.fill(0x42, 320, 448)
  bytes.fill(0x63, 512, 768)
  if (signatureSize) {
    bytes.writeUInt32LE(0x1d, 256)
    bytes.writeUInt32LE(16, 260)
    bytes.writeUInt32LE(768, 264)
    bytes.writeUInt32LE(signatureSize, 268)
    bytes.fill(0xa7, 768)
  }
  return bytes
}

test('Mach-O comparison permits adding or replacing only the signature', () => {
  assertEquivalentMachO(machoFixture(), machoFixture(64))
  assertEquivalentMachO(machoFixture(32), machoFixture(64))
  const signed = machoFixture(64)
  signed.fill(0xd2, 768)
  assertEquivalentMachO(machoFixture(32), signed)
})

test('Mach-O comparison rejects changed code, link data, load commands and malformed bounds', () => {
  for (const mutate of [
    b => { b[330] ^= 1 },
    b => { b[550] ^= 1 },
    b => { b.writeUInt32LE(7, 32 + 56) },
    b => { b.writeUInt32LE(2000, 152) },
    b => { b.writeBigUInt64LE(0xffffffffffffffffn, 144) },
    b => { b.writeUInt32LE(760, 264) },
    b => { b.writeUInt32LE(999, 16) },
    b => { b.writeUInt32LE(0, 36) },
  ]) {
    const bundled = machoFixture(64)
    mutate(bundled)
    assert.throws(() => assertEquivalentMachO(machoFixture(32), bundled))
  }
  const compiled = machoFixture()
  compiled[260] = 1
  assert.throws(() => assertEquivalentMachO(compiled, machoFixture(64)), /overwrites/)
  assert.throws(() => assertEquivalentMachO(machoFixture(), machoFixture(64).subarray(0, 800)))
})

test('release automation creates only a draft for subsequent VM acceptance', async () => {
  const { readFile } = await import('node:fs/promises')
  const workflow = await readFile(new URL('../.github/workflows/adaptive-release.yml', import.meta.url), 'utf8')
  assert.match(workflow, /if: inputs\.target == 'all' && inputs\.create_draft/)
  const matrix = JSON.parse(await readFile(new URL('../.github/adaptive-targets.json', import.meta.url)))
  assert.deepEqual(matrix.map(row => row.target).sort(), Object.keys(targets).sort())
  for (const row of matrix) {
    assert.ok(row.os && row.testOS && typeof row.native === 'boolean')
    assert.equal(row.native, !['aarch64-pc-windows-msvc', 'armv7-unknown-linux-gnueabihf'].includes(row.target))
  }
  assert.match(workflow, /gh release create[^\n]+--draft --prerelease/)
  assert.doesNotMatch(workflow, /--draft[= ]false|gh release edit/)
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
      manifest.coreSourceSha256 = sha256(pe)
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
        manifest.coreSourceSha256 = sha256(mac)
        manifest.coreBuildId = 'synthetic-go-build-id-for-archive-test'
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

