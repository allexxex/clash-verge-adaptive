import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { extraName, validateExtra } from './adaptive-extra.mjs'
import { releaseLayout, verifySignature } from './adaptive-publication.mjs'

test('the public release has the complete Windows, macOS and Linux distribution matrix', () => {
  const rows = releaseLayout('0.1.0')
  assert.equal(rows.length, 14)
  assert.equal(new Set(rows.map(r => r.target)).size, 7)
  assert.deepEqual(['.exe', '.dmg', '.app.tar.gz', '.deb', '.rpm'].map(suffix => rows.filter(r => r.name.endsWith(suffix)).length), [4, 2, 2, 3, 3])
  assert.equal(rows.filter(r => r.sign).length, 8)
  assert.equal(new Set(rows.flatMap(r => r.platforms)).size, 11)
  assert.ok(rows.every(r => r.name.startsWith('Clash.Verge.Adaptive') && !r.name.includes('/')))
  assert.throws(() => releaseLayout('../0.1.0'))
  assert.throws(() => releaseLayout('0.1.0-rc.1'))
  assert.throws(() => extraName('i686-pc-windows-msvc', '0.1.0'))
})

test('the WebView2 fixed-runtime overlay does not inherit bootstrapper-only options', async () => {
  const load = async name => JSON.parse(await readFile(new URL('../src-tauri/' + name, import.meta.url)))
  const base = (await load('tauri.conf.json')).bundle?.windows?.webviewInstallMode
  const windows = (await load('tauri.windows.conf.json')).bundle.windows.webviewInstallMode
  const standard = { ...base, ...windows }
  // Tauri deep-merges --config. Leave silent at its default (true) in the standard build.
  assert.deepEqual(standard, { type: 'embedBootstrapper' })
  const fixed = { type: 'fixedRuntime', path: 'WebView2' }
  assert.deepEqual({ ...standard, ...fixed }, fixed)
})

test('a standard installer or wrong Microsoft runtime cannot stand in for a fixed installer', async () => {
  const lock = JSON.parse(await readFile(new URL('./adaptive-webview2.json', import.meta.url)))
  const target = 'aarch64-pc-windows-msvc'
  const version = '0.1.0'
  const manifest = {
    target, version, requiredFiles: [{ path: 'app/clash-verge-adaptive.exe', sha256: 'a'.repeat(64) }],
    artifacts: [{ kind: 'installer-exe', sha256: 'b'.repeat(64), size: 50000000 }],
    extra: {
      kind: 'installer-fixed', name: extraName(target, version), sha256: 'c'.repeat(64), size: 325000000,
      runtime: lock.version, browserSha256: lock.arm64.browserSha256, guiSha256: 'd'.repeat(64),
    },
  }
  assert.equal(validateExtra(manifest), manifest.extra)
  for (const patch of [
    { name: '../other.exe' }, { sha256: 'b'.repeat(64) }, { guiSha256: 'a'.repeat(64) },
    { runtime: '0.0.0.0' }, { size: 52000000 }, { browserSha256: lock.x64.browserSha256 },
  ]) assert.throws(() => validateExtra({ ...manifest, extra: { ...manifest.extra, ...patch } }))
})

test('a Tauri signature is bound to its content, signer, filename and version', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const id = randomBytes(8)
  const key = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
  const encode = data => Buffer.from(data).toString('base64')
  const pub = encode('untrusted comment: test key\n' + encode(Buffer.concat([Buffer.from('Ed'), id, key])) + '\n')
  const digest = createHash('blake2b512').update('test archive').digest()
  const raw = sign(null, digest, privateKey)
  const signature = encode(Buffer.concat([Buffer.from('ED'), id, raw]))
  const comment = 'timestamp:1780000000\tfile:payload.exe\tversion:0.1.0'
  const global = encode(sign(null, Buffer.concat([raw, Buffer.from(comment)]), privateKey))
  const encoded = text => encode(['untrusted comment: test', signature, 'trusted comment: ' + text, global].join('\n') + '\n')
  const verify = (hash, name, version, data, pk) => verifySignature(hash, name, version, data, pk)
  verify(digest, 'payload.exe', '0.1.0', encoded(comment), pub)
  assert.throws(() => verify(randomBytes(64), 'payload.exe', '0.1.0', encoded(comment), pub))
  assert.throws(() => verify(digest, 'other.exe', '0.1.0', encoded(comment), pub))
  assert.throws(() => verify(digest, 'payload.exe', '0.2.0', encoded(comment), pub))
  assert.throws(() => verify(digest, 'payload.exe', '0.1.0', encoded(comment.replace('178', '179')), pub))
  assert.throws(() => verify(digest, 'payload.exe', '0.1.0', encoded(comment), encode('invalid')))
})
