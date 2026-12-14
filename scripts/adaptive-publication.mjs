import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { targets, validateManifest, verifyTarget } from './adaptive-release.mjs'
import { extraName, fileHash, verifyExtra } from './adaptive-extra.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const keyFile = path.join(root, 'docs/adaptive-release.pub')
const repo = 'allexxex/clash-verge-adaptive'
const linuxNames = { amd64: ['amd64', 'x86_64'], arm64: ['arm64', 'aarch64'], arm: ['armhf', 'armhfp'] }

export function releaseLayout(version) {
  assert.match(version, /^\d+\.\d+\.\d+$/)
  const base = 'Clash.Verge.Adaptive_' + version + '_'
  const result = []
  for (const [target, info] of Object.entries(targets)) {
    const put = (kind, name, platforms = []) => result.push({
      target, kind, name, platforms, sign: platforms.length > 0, inlineOnly: info.os === 'linux' && info.arch !== 'amd64',
    })
    const arch = target.split('-')[0]
    if (info.os === 'windows') {
      put('installer-exe', base + (info.arch === 'amd64' ? 'x64' : 'arm64') + '-setup.exe',
        ['windows-' + arch, 'windows-' + arch + '-nsis'])
      put('installer-fixed', extraName(target, version), ['windows-' + arch + '-fixed-nsis'])
    } else if (info.os === 'darwin') {
      put('installer-dmg', base + (info.arch === 'amd64' ? 'x64' : 'aarch64') + '.dmg')
      put('app-archive', extraName(target, version), ['darwin-' + arch, 'darwin-' + arch + '-app'])
    } else {
      const [deb, rpm] = linuxNames[info.arch]
      const linux = 'linux-' + arch
      put('installer-deb', base + deb + '.deb', info.arch === 'amd64' ? [linux, linux + '-deb'] : [linux + '-deb'])
      put('installer-rpm', 'Clash.Verge.Adaptive-' + version + '-1.' + rpm + '.rpm', [linux + '-rpm'])
    }
  }
  assert.equal(new Set(result.map(r => r.name)).size, 14)
  assert.equal(result.filter(r => r.sign).length, 12)
  assert.equal(result.filter(r => r.inlineOnly).length, 4)
  assert.equal(new Set(result.flatMap(r => r.platforms)).size, 17)
  return result
}

export function verifySignature(digest, name, version, encoded, pub) {
  // Tauri rejects noncanonical base64 that Buffer.from would silently accept.
  const decode = text => {
    const bytes = Buffer.from(text, 'base64')
    assert.equal(bytes.toString('base64'), text)
    return bytes
  }
  const split = text => new TextDecoder('utf-8', { fatal: true }).decode(decode(text)).trimEnd().split(/\r?\n/)
  const keyRows = split(pub.trim())
  const rows = split(encoded)
  assert.equal(keyRows.length, 2)
  assert.equal(rows.length, 4)
  const key = decode(keyRows[1])
  const signature = decode(rows[1])
  const global = decode(rows[3])
  assert.equal(key.length, 42)
  assert.equal(signature.length, 74)
  assert.equal(global.length, 64)
  assert.equal(key.subarray(0, 2).toString(), 'Ed')
  assert.equal(signature.subarray(0, 2).toString(), 'ED')
  assert.ok(key.subarray(2, 10).equals(signature.subarray(2, 10)))
  const publicKey = createPublicKey({
    type: 'spki', format: 'der',
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.subarray(10)]),
  })
  const raw = signature.subarray(10)
  assert.equal(digest.length, 64)
  assert(verify(null, digest, publicKey, raw), 'File signature does not match ' + name)
  assert.match(rows[2], /^trusted comment: timestamp:\d+\tfile:[\w.-]+\tversion:[\d.]+$/)
  assert.ok(rows[2].endsWith('\tfile:' + name + '\tversion:' + version), 'Trusted filename or version differs')
  const comment = Buffer.from(rows[2].slice('trusted comment: '.length))
  assert(verify(null, Buffer.concat([raw, comment]), publicKey, global), 'Invalid trusted comment')
}

async function verifyFile(file, version, signature, pub) {
  const digest = createHash('blake2b512')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  verifySignature(digest.digest(), path.basename(file), version, signature, pub)
}

async function stage(layout, version, artifacts, dest, commit) {
  assert.match(commit, /^[0-9a-f]{40}$/)
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), commit)
  await fs.mkdir(dest, { recursive: true })
  assert.deepEqual(await fs.readdir(dest), [], 'Use an empty public output directory')
  for (const target of Object.keys(targets)) {
    const directory = path.join(artifacts, target)
    const manifest = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json')))
    validateManifest(manifest, target, version, commit)
    await verifyTarget(directory, manifest, version, commit)
    const extra = await verifyExtra(directory, manifest)
    const rows = [...manifest.artifacts, ...(extra ? [extra] : [])]
    for (const spec of layout.filter(r => r.target === target)) {
      const row = rows.find(r => r.kind === spec.kind)
      assert.ok(row, 'Missing ' + target + ' ' + spec.kind)
      const file = path.join(dest, spec.name)
      await fs.copyFile(path.join(directory, row.name), file)
      assert.equal(await fileHash(file), row.sha256)
      console.log(row.sha256, spec.name)
    }
  }
}

async function finalize(layout, version, dest, create) {
  const key = await fs.readFile(keyFile, 'utf8')
  const feed = path.join(dest, 'latest.json')
  const existing = create ? null : JSON.parse(await fs.readFile(feed, 'utf8'))
  const platforms = {}
  const expected = ['latest.json']
  const temporary = []
  const hashes = []
  for (const spec of layout) {
    expected.push(spec.name)
    const file = path.join(dest, spec.name)
    assert.ok((await fs.lstat(file)).isFile())
    if (!spec.sign) continue
    if (!spec.inlineOnly) expected.push(spec.name + '.sig')
    let signature
    if (spec.inlineOnly && !create) {
      signature = existing.platforms[spec.platforms[0]].signature
    } else {
      const sidecar = file + '.sig'
      assert.ok((await fs.lstat(sidecar)).isFile())
      signature = (await fs.readFile(sidecar, 'utf8')).trim()
      if (spec.inlineOnly) temporary.push(spec.name + '.sig')
    }
    await verifyFile(file, version, signature, key)
    for (const platform of spec.platforms) {
      assert.ok(!platforms[platform])
      platforms[platform] = {
        signature, url: 'https://github.com/' + repo + '/releases/download/v' + version + '/' + spec.name,
      }
    }
  }
  const notes = 'Clash Verge Adaptive ' + version + ' · 可手动或自动从自适应版 GitHub 仓库检查更新。' +
    '签名验证通过并经你确认后，客户端和自适应内核一同升级。固定版 WebView2 使用独立升级包。'
  if (create) {
    assert.deepEqual((await fs.readdir(dest)).sort(), [...expected.slice(1), ...temporary].sort())
    const data = { version, notes, pub_date: new Date().toISOString(), platforms }
    await fs.writeFile(feed, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
  }
  const data = existing ?? JSON.parse(await fs.readFile(feed, 'utf8'))
  assert.equal(new Date(data.pub_date).toISOString(), data.pub_date)
  assert.deepEqual(data, { version, notes, pub_date: data.pub_date, platforms })
  // Keep Linux ARM signatures in the verified manifest only, retaining 23 public assets.
  for (const name of temporary) await fs.unlink(path.join(dest, name))
  assert.deepEqual((await fs.readdir(dest)).sort(), expected.sort())
  for (const name of expected) hashes.push(await fileHash(path.join(dest, name)) + '  ' + name)
  if (create) await fs.writeFile(dest + '.SHA256SUMS.txt', hashes.join('\n') + '\n')
  console.log('Verified', expected.length, 'assets,', layout.filter(r => r.sign).length,
    'independent signatures and', Object.keys(platforms).length, 'updater endpoints')
  console.log(hashes.join('\n'))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [operation, output, artifacts, commit] = process.argv.slice(2)
  const version = JSON.parse(await fs.readFile(path.join(root, 'package.json'))).version
  const layout = releaseLayout(version)
  const dest = path.resolve(output)
  if (operation === 'stage') {
    await stage(layout, version, path.resolve(artifacts), dest, commit)
  } else if (operation === 'files-to-sign') {
    for (const row of layout.filter(r => r.sign)) console.log(path.join(dest, row.name))
  } else if (operation === 'finalize' || operation === 'verify') {
    await finalize(layout, version, dest, operation === 'finalize')
  } else {
    throw Error('Usage: adaptive-publication.mjs stage <output> <artifacts> <commit> OR files-to-sign|finalize|verify <output>')
  }
}
