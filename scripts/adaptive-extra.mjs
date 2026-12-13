import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)
const lock = JSON.parse(await fs.readFile(path.join(here, 'adaptive-webview2.json')))
const app = 'Clash Verge Adaptive.app'
const gui = 'clash-verge-adaptive.exe'
const windows = { 'x86_64-pc-windows-msvc': 'x64', 'aarch64-pc-windows-msvc': 'arm64' }
const mac = { 'aarch64-apple-darwin': 'aarch64', 'x86_64-apple-darwin': 'x64' }

export async function fileHash(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

export function extraName(target, version) {
  assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
  const base = 'Clash.Verge.Adaptive_' + version + '_'
  if (Object.hasOwn(windows, target)) return base + windows[target] + '_fixed_webview2-setup.exe'
  if (Object.hasOwn(mac, target)) return base + mac[target] + '.app.tar.gz'
  assert.match(target, /^(?:x86_64|aarch64|armv7)-unknown-linux-(?:gnu|gnueabihf)$/)
  return null
}

export function validateExtra(manifest) {
  const { target, version, extra } = manifest
  const name = extraName(target, version)
  if (!name) {
    assert.equal(extra, undefined)
    return null
  }
  assert.equal(extra?.name, name, 'Missing or mismatched platform package')
  assert.ok(Number.isSafeInteger(extra.size) && extra.size > 0)
  assert.match(extra.sha256, /^[a-f0-9]{64}$/)
  if (Object.hasOwn(windows, target)) {
    assert.equal(extra.kind, 'installer-fixed')
    assert.equal(extra.runtime, lock.version)
    assert.equal(extra.browserSha256, lock[windows[target]].browserSha256)
    assert.match(extra.guiSha256, /^[a-f0-9]{64}$/)
    const regular = manifest.artifacts.find(r => r.kind === 'installer-exe')
    const primary = manifest.requiredFiles.find(r => r.path.endsWith('/' + gui))
    assert.ok(regular && primary && extra.sha256 !== regular.sha256 && extra.guiSha256 !== primary.sha256)
    assert.ok(extra.size > regular.size + 100 * 1024 * 1024, 'Runtime not present in installer')
  } else {
    assert.equal(extra.kind, 'app-archive')
  }
  return extra
}

export async function verifyExtra(directory, manifest) {
  const extra = validateExtra(manifest)
  if (!extra) return null
  const file = path.join(directory, extra.name)
  const stat = await fs.lstat(file)
  assert.ok(stat.isFile() && stat.size === extra.size)
  assert.equal(await fileHash(file), extra.sha256)
  return extra
}

async function finish(target) {
  const directory = path.join(root, 'dist-release', target)
  const file = path.join(directory, 'manifest.json')
  const manifest = JSON.parse(await fs.readFile(file))
  const version = JSON.parse(await fs.readFile(path.join(root, 'package.json'))).version
  assert.equal(target, manifest.target)
  assert.equal(manifest.version, version)
  assert.equal(manifest.sourceCommit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim())
  const name = extraName(target, version)
  if (!name) return
  const destination = path.join(directory, name)
  const built = path.join(process.env.CARGO_TARGET_DIR || path.join(root, 'target'), target, 'release')
  const bundle = path.join(built, 'bundle')
  let details
  if (Object.hasOwn(windows, target)) {
    const nsis = path.join(bundle, 'nsis')
    const packages = (await fs.readdir(nsis)).filter(file => file.endsWith('-setup.exe'))
    assert.equal(packages.length, 1)
    await fs.copyFile(path.join(nsis, packages[0]), destination)
    details = {
      kind: 'installer-fixed', runtime: lock.version,
      browserSha256: await fileHash(path.join(root, 'src-tauri/WebView2/msedgewebview2.exe')),
      guiSha256: await fileHash(path.join(built, gui)),
    }
  } else {
    const source = path.join(bundle, 'macos')
    execFileSync('codesign', ['--verify', '--deep', '--strict', path.join(source, app)])
    // The updater expects a single .app at the archive root, without a portable flag.
    execFileSync('tar', ['-czf', destination, '-C', source, app], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
    details = { kind: 'app-archive' }
  }
  manifest.extra = { name, ...details, size: (await fs.stat(destination)).size, sha256: await fileHash(destination) }
  await verifyExtra(directory, manifest)
  await fs.writeFile(file, JSON.stringify(manifest, null, 2) + '\n')
  console.log('Verified', name, manifest.extra.sha256)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await finish(process.argv[2])
}
