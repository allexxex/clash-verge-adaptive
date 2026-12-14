// Exercise only fresh, disposable GitHub-hosted machines. Never launch a daily installation.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { binaryArchitecture, sha256, targetInfo, validateManifest } from './adaptive-release.mjs'
import { smokeInstall } from './adaptive-smoke-install.mjs'
import { fileHash, verifyExtra } from './adaptive-extra.mjs'
import { smokeDesktopRestart } from './adaptive-smoke-restart.mjs'

const env = process.env
assert(env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted' &&
  env.ADAPTIVE_INSTALL_SMOKE === '1', 'Package acceptance requires a clean hosted runner')
const [target, commit] = process.argv.slice(2)
const info = targetInfo(target)
const windows = process.platform === 'win32'
const mac = process.platform === 'darwin'
const armv7 = info.arch === 'arm'
assert.equal(info.os, windows ? 'windows' : process.platform)
assert.equal(env.RUNNER_ARCH, info.arch === 'arm64' ? 'ARM64' : 'X64')
assert.match(commit, /^[a-f0-9]{40}$/)
const directory = path.resolve('candidate')
const manifest = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json')))
validateManifest(manifest, target, JSON.parse(await fs.readFile('package.json')).version, commit)
const extra = await verifyExtra(directory, manifest)
for (const row of manifest.artifacts) {
  const file = path.join(directory, row.name)
  assert.equal((await fs.stat(file)).size, row.size)
  assert.equal(sha256(await fs.readFile(file)), row.sha256, row.name)
  console.log(row.sha256, row.name)
}

// Tauri requires a canonical executable path. On macOS /tmp points to /private/tmp.
const scratch = await fs.realpath(await fs.mkdtemp(path.join(windows ? os.tmpdir() : '/tmp', 'cva-')))
const proxyPort = 17897
const local = '127.0.0.1'
const guiName = 'clash-verge-adaptive' + (windows ? '.exe' : '')
const coreName = 'verge-mihomo-adaptive' + (windows ? '.exe' : '')
const dataRoot = windows ? env.APPDATA : mac ? path.join(os.homedir(), 'Library/Application Support') :
  env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share')
const installedData = path.join(dataRoot, 'io.github.clash-verge-rev.adaptive.local')

async function listening() {
  const socket = net.connect(proxyPort, local)
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(1200) })
    return true
  } catch (error) {
    if (error.code === 'ECONNREFUSED') return false
    throw error
  } finally { socket.destroy() }
}

async function proxyOnce() {
  const token = randomUUID()
  let deliveries = 0
  const origin = http.createServer((request, response) => {
    if (request.url === '/ready') return response.end('ready')
    deliveries++
    response.end(request.url === '/' + token ? token : 'wrong path')
  })
  origin.listen(0, local)
  await once(origin, 'listening')
  try {
    const host = local + ':' + origin.address().port
    const viaProxy = endpoint => new Promise((resolve, reject) => {
      const request = http.get({
        hostname: local, port: proxyPort, path: 'http://' + host + '/' + endpoint,
        headers: { host, connection: 'close' }, agent: false, signal: AbortSignal.timeout(10000),
      }, response => {
        let data = ''
        response.on('data', chunk => { data += chunk })
        response.on('end', () => resolve({ status: response.statusCode, body: data }))
        response.on('error', reject)
      })
      request.on('error', reject)
    })
    // The listener can be bound while the tunnel is still initializing.
    // Retry only a disposable readiness probe. Never replay the delivery assertion.
    const deadline = Date.now() + 20000
    for (;;) {
      const probe = await viaProxy('ready').catch(error => ({ status: error.code }))
      if (probe.status === 200 && probe.body === 'ready') break
      console.log('Waiting for forwarding, readiness result:', probe.status)
      assert(Date.now() < deadline, 'Mixed port did not become ready for forwarding')
      await delay(450)
    }
    const response = await viaProxy(token)
    assert.equal(response.status, 200)
    assert.equal(response.body, token)
    await delay(700)
    assert.equal(deliveries, 1)
  } finally {
    origin.closeAllConnections()
    origin.close()
  }
}

async function launch(executable, data = installedData, probe) {
  assert.equal(await listening(), false, 'Mixed port was already occupied')
  const runtime = path.join(data, 'clash-verge.yaml')
  if (!probe) await assert.rejects(fs.stat(runtime), { code: 'ENOENT' })
  const app = spawn(executable, [], {
    cwd: path.dirname(executable), detached: !windows, stdio: ['ignore', 'inherit', 'inherit'],
  })
  await once(app, 'spawn')
  const alive = () => assert(app.exitCode === null && app.signalCode === null,
    'GUI exited early: ' + (app.exitCode ?? app.signalCode))
  try {
    const deadline = Date.now() + 90000
    while (!(await listening())) {
      alive()
      assert(Date.now() < deadline, 'GUI did not start its bundled core')
      await delay(400)
    }
    const text = await fs.readFile(runtime, 'utf8')
    assert.match(text, /^mixed-port:\s*17897\s*$/m)
    if (probe) await probe(text)
    else await proxyOnce()
    if (windows && info.arch === 'amd64' && data === installedData && env.MANAGER_COMMIT) {
      const manager = path.resolve('manager-under-test')
      const current = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: manager, encoding: 'utf8' }).trim()
      assert.equal(current, env.MANAGER_COMMIT)
      const output = execFileSync('go', ['test', '-p', '2', '-mod=readonly', '-count=1', '-v', '-run', '^TestInstalledAdaptiveClient$', '.'], {
        cwd: manager, encoding: 'utf8', timeout: 180000,
        env: { ...env, CVA_TEST_INSTALLED_EXE: executable, CGO_ENABLED: '0', GOMAXPROCS: '2' },
      })
      assert.match(output, /--- PASS: TestInstalledAdaptiveClient /)
      console.log('Verified the installed executable and automatic pipe discovery with manager revision', current)
    }
    alive()
    if (!probe) console.log('GUI stayed running and delivered one loopback request via its own mixed port.', data)
  } catch (error) {
    const log = await fs.readFile(path.join(data, 'logs/latest.log'), 'utf8').catch(() => '')
    console.error(log.split('\n').filter(line => /error|warn|fail/i.test(line) && !/secret|token|password/i.test(line))
      .slice(-12).map(line => line.slice(0, 300)).join('\n'))
    throw error
  } finally {
    // Stop only this test's process tree. Forced teardown does not test graceful shutdown.
    if (windows) {
      if (app.exitCode === null && app.signalCode === null) {
        const exited = once(app, 'close', { signal: AbortSignal.timeout(15000) })
        execFileSync('taskkill.exe', ['/PID', String(app.pid), '/T', '/F'], { windowsHide: true })
        await exited
      }
    } else {
      for (const signal of ['SIGTERM', 'SIGKILL']) {
        try { process.kill(-app.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
        await delay(900)
      }
    }
    for (let i = 0; i < 25 && await listening(); i++) await delay(200)
    assert.equal(await listening(), false, 'Mixed port still occupied after test')
  }
}

// In the disposable VM, check upstream paths for unintended migration or removal.
// These are synthetic files, never a user's subscription or a running upstream service.
const sentinels = new Map()
async function checkUpstream() {
  for (const [file, value] of sentinels) {
    assert.deepEqual(await fs.readdir(path.dirname(file)), [path.basename(file)])
    assert.equal(await fs.readFile(file, 'utf8'), value)
  }
}

try {
  if (windows) {
    for (const file of [
      path.join(env.APPDATA, 'io.github.clash-verge-rev.clash-verge-rev', 'verge.yaml'),
      path.join(env.ProgramFiles, 'Clash Verge', 'upstream-marker.txt'),
    ]) {
      const value = '# ' + randomUUID()
      await fs.mkdir(path.dirname(file))
      await fs.writeFile(file, value, { flag: 'wx' })
      sentinels.set(file, value)
    }
  }
  const portable = manifest.artifacts.find(row => row.kind.startsWith('portable-'))
  // Git Bash tar treats a Windows drive letter as a remote archive host.
  const tar = windows ? path.join(env.SystemRoot, 'System32', 'tar.exe') : 'tar'
  execFileSync(tar, ['-xf', path.join(directory, portable.name), '-C', scratch])
  const paths = new Map()
  for (const row of manifest.requiredFiles) {
    const full = path.join(scratch, row.path)
    const bytes = await fs.readFile(full)
    assert.equal(sha256(bytes), row.sha256, row.path)
    const name = path.basename(full)
    if (name === guiName || name === coreName) assert.equal(binaryArchitecture(bytes), info.arch)
    paths.set(name, full)
  }
  const core = paths.get(coreName)
  const runCore = (file, extra) => execFileSync(process.execPath, ['scripts/adaptive-smoke-core.mjs', file],
    { stdio: 'inherit', timeout: 240000, env: { ...env, ...extra } })
  const useTun = windows && info.arch === 'amd64'
  runCore(core, armv7 ? { CVA_CORE_RUNNER: 'qemu-arm' } : {})
  if (!armv7) {
    execFileSync(process.execPath, ['scripts/adaptive-smoke-publisher-control.mjs', core],
      { stdio: 'inherit', timeout: 120000 })
    const portableRoot = path.dirname(paths.get('portable.flag'))
    const launcher = info.os === 'linux' ? path.join(portableRoot, '..', 'start.sh') : paths.get(guiName)
    const data = path.join(portableRoot, 'data')
    await launch(launcher, data)
    await smokeDesktopRestart({ data, proxyPort, launch: probe => launch(launcher, data, probe) })
    if (windows) {
      const override = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        String.raw`Test-Path -LiteralPath 'HKCU:\Software\Classes\clash-verge-adaptive'`], { encoding: 'utf8' })
      assert.equal(override.trim(), 'False', 'Portable launch registered a URL handler')
    }
    if (info.os === 'linux') {
      const handler = execFileSync('xdg-mime', ['query', 'default', 'x-scheme-handler/clash-verge-adaptive'],
        { encoding: 'utf8' })
      assert.equal(handler.trim(), '', 'Portable launch registered a desktop handler')
    }
  }
  const temp = path.join(scratch, 'installation')
  await fs.mkdir(temp)
  await checkUpstream()
  const installed = await smokeInstall({
    manifest, directory, temp,
    upgradeData: windows && info.arch === 'amd64' ? installedData : undefined,
    launch: async executable => {
      await checkUpstream()
      await launch(executable)
      if (useTun) runCore(path.join(path.dirname(executable), coreName), { CVA_WINDOWS_TUN: '1' })
      await checkUpstream()
    },
  })
  await checkUpstream()
  if (windows) {
    const fixed = path.join(scratch, 'fixed-install')
    await fs.mkdir(fixed)
    // Tauri embeds the fixed runtime path in a separate GUI executable.
    // All other files, including the selected project's core, must match.
    const fixedManifest = {
      ...manifest,
      requiredFiles: manifest.requiredFiles.map(row => row.path.endsWith('/' + guiName)
        ? { ...row, sha256: extra.guiSha256 } : row),
      artifacts: [{ ...extra, kind: 'installer-exe' }],
    }
    const fixedResult = await smokeInstall({
      manifest: fixedManifest, directory, temp: fixed,
      launch: async executable => {
        const browser = path.join(path.dirname(executable), 'WebView2', 'msedgewebview2.exe')
        assert.equal(await fileHash(browser), extra.browserSha256)
        assert.equal(binaryArchitecture(await fs.readFile(browser)), info.arch)
        await launch(executable, installedData, async () => {
          await proxyOnce()
          // A system-wide Evergreen browser must not mask missing fixed files.
          const deadline = Date.now() + 30000
          for (;;) {
            const processes = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
              'Get-Process -Name msedgewebview2 -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }; exit 0'],
            { encoding: 'utf8', windowsHide: true })
            if (processes.split(/\r?\n/).some(s => s.toLowerCase() === browser.toLowerCase())) break
            assert(Date.now() < deadline, 'The installed application did not launch the pinned WebView2 runtime')
            await delay(1000)
          }
        })
        await checkUpstream()
      },
    })
    assert(fixedResult.launched && fixedResult.uninstalled)
    assert(!(await fs.stat(path.join(fixed, 'installed/WebView2/msedgewebview2.exe')).catch(() => null)))
    installed.checked.push('installer-fixed')
  }
  if (mac) {
    const updater = path.join(scratch, 'updater')
    const app = 'Clash Verge Adaptive.app'
    await fs.mkdir(updater)
    const file = path.join(directory, extra.name)
    const pathsInTar = execFileSync(tar, ['-tzf', file], { encoding: 'utf8' }).trimEnd().split('\n')
    assert(pathsInTar.every(name => name.startsWith(app + '/') && !name.split('/').includes('..')))
    execFileSync(tar, ['-xzf', file, '-C', updater])
    execFileSync('codesign', ['--verify', '--deep', '--strict', path.join(updater, app)])
    for (const row of manifest.requiredFiles.filter(r => r.path.includes('/' + app + '/'))) {
      const relative = row.path.slice(row.path.indexOf(app + '/'))
      assert.equal(await fileHash(path.join(updater, relative)), row.sha256, relative)
    }
    await launch(path.join(updater, app, 'Contents/MacOS', guiName), installedData, proxyOnce)
    installed.checked.push('app-archive')
  }
  await checkUpstream()
  console.log(JSON.stringify({ target, commit, portableLaunch: !armv7, installed }))
} finally {
  await fs.rm(scratch, { force: true, recursive: true, maxRetries: 5, retryDelay: 500 })
}
