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
    const put = (kind, name, platforms = [], sign = platforms.length > 0) => result.push({ target, kind, name, platforms, sign })
    const arch = info.arch === 'amd64' ? 'x86_64' : 'aarch64'
    if (info.os === 'windows') {
      put('installer-exe', base + (info.arch === 'amd64' ? 'x64' : 'arm64') + '-setup.exe',
        ['windows-' + arch, 'windows-' + arch + '-nsis'])
      put('installer-fixed', extraName(target, version), [], true)
    } else if (info.os === 'darwin') {
      put('installer-dmg', base + (info.arch === 'amd64' ? 'x64' : 'aarch64') + '.dmg')
      put('app-archive', extraName(target, version), ['darwin-' + arch, 'darwin-' + arch + '-app'])
    } else {
      const [deb, rpm] = linuxNames[info.arch]
      put('installer-deb', base + deb + '.deb', info.arch === 'amd64' ? ['linux-x86_64', 'linux-x86_64-deb'] : [])
      put('installer-rpm', 'Clash.Verge.Adaptive-' + version + '-1.' + rpm + '.rpm',
        info.arch === 'amd64' ? ['linux-x86_64-rpm'] : [])
    }
  }
  assert.equal(new Set(result.map(r => r.name)).size, 14)
  assert.equal(result.filter(r => r.sign).length, 8)
  return result
}

export function verifySignature(digest, name, version, encoded, pub) {
  const split = text => Buffer.from(text.trim(), 'base64').toString('utf8').trimEnd().split(/\r?\n/)
  const keyRows = split(pub)
  const rows = split(encoded)
  assert.equal(keyRows.length, 2)
  assert.equal(rows.length, 4)
  const key = Buffer.from(keyRows[1], 'base64')
  const signature = Buffer.from(rows[1], 'base64')
  const global = Buffer.from(rows[3], 'base64')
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

async function signatureFor(file, version, pub) {
  const digest = createHash('blake2b512')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  const signature = (await fs.readFile(file + '.sig', 'utf8')).trim()
  verifySignature(digest.digest(), path.basename(file), version, signature, pub)
  return signature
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
  const platforms = {}
  const expected = ['latest.json']
  const hashes = []
  for (const spec of layout) {
    expected.push(spec.name)
    const file = path.join(dest, spec.name)
    assert.ok((await fs.lstat(file)).isFile())
    if (!spec.sign) continue
    expected.push(spec.name + '.sig')
    const signature = await signatureFor(file, version, key)
    for (const platform of spec.platforms) {
      assert.ok(!platforms[platform])
      platforms[platform] = {
        signature, url: 'https://github.com/' + repo + '/releases/download/v' + version + '/' + spec.name,
      }
    }
  }
  const feed = path.join(dest, 'latest.json')
  if (create) {
    const notes = 'Clash Verge Adaptive ' + version + ' · 支持自适应节点测速，修复直连 Workers 同步超时。使用方法见 GitHub Release。'
    const data = { version, notes, pub_date: new Date().toISOString(), platforms }
    await fs.writeFile(feed, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
  }
  const data = JSON.parse(await fs.readFile(feed, 'utf8'))
  assert.equal(data.version, version)
  assert.ok(Number.isFinite(Date.parse(data.pub_date)))
  assert.deepEqual(data.platforms, platforms)
  assert.deepEqual((await fs.readdir(dest)).sort(), expected.sort())
  for (const name of expected) hashes.push(await fileHash(path.join(dest, name)) + '  ' + name)
  if (create) await fs.writeFile(dest + '.SHA256SUMS.txt', hashes.join('\n') + '\n')
  console.log('Verified', expected.length, 'assets, eight independent signatures and', Object.keys(platforms).length, 'updater endpoints')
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
