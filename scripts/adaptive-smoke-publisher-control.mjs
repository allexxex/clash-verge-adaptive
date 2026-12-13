import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

if (process.argv.length !== 3 || process.argv[2] === '--help') {
  console.log('Usage: node scripts/adaptive-smoke-publisher-control.mjs <core>')
  console.log('Requires Node 26 on Windows, macOS or Linux. Copies the core into a temporary installation with no portable flag.')
  console.log('Tests only private IPC and isolated loopback services; no GUI, browser, TUN, system proxy, real account or subscription.')
  process.exit(process.argv[2] === '--help' ? 0 : 2)
}
const windows = process.platform === 'win32'
assert(['win32', 'darwin', 'linux'].includes(process.platform))
assert(Number(process.versions.node.split('.')[0]) >= 26, 'Node 26 or newer is required')
const source = path.resolve(process.argv[2])
assert((await fs.stat(source)).isFile(), 'Core executable is missing')
// Use a short per-test directory on Unix to stay below sockaddr_un limits.
const parent = windows ? path.resolve(os.tmpdir()) : '/tmp'
const temporary = await fs.mkdtemp(path.join(parent, 'cva-publisher-control-'))
const installation = path.join(temporary, 'installation')
const userDirectory = path.join(temporary, 'user-data')
const executable = path.join(installation, 'verge-mihomo-adaptive' + (windows ? '.exe' : ''))
const configFile = path.join(userDirectory, 'config.yaml')
const launchFile = path.join(userDirectory, '.adaptive-publisher-launch.url')
const local = '127.0.0.1'
const pipe = windows ? '\\\\.\\pipe\\verge-mihomo-adaptive-local-control-smoke-' + randomUUID() : path.join(userDirectory, 'verge-adaptive.sock')
const secret = randomBytes(24).toString('hex')
const confidential = new Set([secret, pipe, temporary])
const allowedStates = new Set(['disabled', 'ready', 'scheduled', 'failed', 'unavailable'])
const checks = [], ipcResponses = [], ipcHeaders = [], fixtureSockets = new Set()
let child, failure, coreLog = '', stopping = false, starts = 0, result
let controllerPort, managementPort, sitePort, mixedPort, proxyPort
let cookie = '', firstTicket, lastTicket
const proxy = net.createServer(socket => { fixtureSockets.add(socket); socket.on('error', () => {}); socket.once('close', () => fixtureSockets.delete(socket)); socket.destroy() })
const blocker = net.createServer(socket => socket.destroy())

async function listen(server, port = 0) {
  server.listen(port, local)
  await once(server, 'listening')
  return server.address().port
}
async function reservePort() {
  const server = net.createServer()
  const port = await listen(server)
  await new Promise(resolve => server.close(resolve))
  return port
}
async function eventually(check, label, timeout = 12000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (failure) throw failure
    const value = await check()
    if (value) return value
    await delay(75)
  }
  throw new Error('Timed out waiting for ' + label)
}
function call({ port, socketPath, method = 'GET', route = '/', body, headers = {} }) {
  return new Promise((resolve, reject) => {
    const requestHeaders = { ...headers }
    if (body !== undefined) requestHeaders['Content-Length'] = Buffer.byteLength(body)
    const req = http.request({ ...(socketPath ? { socketPath } : { hostname: local, port }),
      method, path: route, headers: requestHeaders, agent: false, signal: AbortSignal.timeout(5000) }, response => {
      const chunks = []
      let size = 0
      response.on('data', bytes => { size += bytes.length; if (size > 256 * 1024) req.destroy(new Error('Oversized fixture response')); else chunks.push(bytes) })
      response.once('error', reject)
      response.once('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString() }))
    })
    req.once('error', reject)
    req.end(body)
  })
}
function ipc(action, overrides = {}) {
  const headers = { Host: 'localhost', 'X-CVA-Desktop': '1', 'Content-Type': 'application/json',
    ...(overrides.tcp ? { Authorization: 'Bearer ' + secret } : {}), ...overrides.headers }
  for (const name of Object.keys(headers)) if (headers[name] === undefined) delete headers[name]
  return call({ ...(overrides.tcp ? { port: controllerPort } : { socketPath: pipe }),
    method: overrides.method || 'POST', route: overrides.route || '/adaptive/publisher',
    body: overrides.body ?? JSON.stringify({ action }), headers })
}
async function control(action, expected) {
  const response = await ipc(action)
  assert.equal(response.status, 200, 'Publisher IPC did not return HTTP 200')
  assert.match(response.headers['content-type'] || '', /^text\/plain(?:;|$)/)
  assert(allowedStates.has(response.text), 'IPC exposed a non-status body, whitespace, or credential')
  assert.equal(response.headers.location, undefined, 'IPC must not return a secret launch URL')
  assert.equal(response.headers['set-cookie'], undefined, 'IPC must not return session credentials')
  ipcHeaders.push(JSON.stringify(response.headers))
  if (expected) assert.equal(response.text, expected, 'Unexpected publisher lifecycle state')
  ipcResponses.push(response.text)
  return response.text
}
async function blocked(action, overrides) {
  const response = await ipc(action, overrides)
  assert(response.status >= 400 && response.status < 500, 'Invalid IPC request was not rejected')
  assert.equal(response.headers.location, undefined)
  assert.equal(response.headers['set-cookie'], undefined)
  await control('status', 'disabled')
}
function listening(port) {
  return new Promise(resolve => {
    const socket = net.connect(port, local)
    let done = false
    const finish = value => { if (!done) { done = true; socket.destroy(); resolve(value) } }
    socket.once('connect', () => finish(true)); socket.once('error', () => finish(false))
    socket.setTimeout(500, () => finish(false))
  })
}
async function closedServices() {
  await eventually(async () => !await listening(managementPort) && !await listening(sitePort), 'both publisher listeners to close', 5000)
}
async function missing(file) {
  try { await fs.stat(file); return false } catch (error) { if (error.code === 'ENOENT') return true; throw error }
}
async function assertInstallationUntouched() {
  assert.deepEqual((await fs.readdir(installation)).sort(), [path.basename(executable)], 'Core wrote into its installation directory')
  assert.equal((await fs.stat(executable)).size, (await fs.stat(source)).size, 'Installed executable changed size')
}
async function assertNoLegacyShortcut(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    assert.notEqual(entry.name.toLowerCase(), 'admin.url', 'Installed mode wrote a reusable legacy admin shortcut')
    if (entry.isDirectory()) await assertNoLegacyShortcut(path.join(directory, entry.name))
  }
}
async function stopCore() {
  stopping = true
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'close')
    child.kill('SIGTERM')
    await Promise.race([closed, delay(2000)])
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
}
async function startCore() {
  await stopCore()
  stopping = false; failure = undefined; starts++
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('CVA_')) delete env[key]
  Object.assign(env, { CVA_DESKTOP_PUBLISHER: '1', CVA_RULE_PORT: String(managementPort), CVA_SITE_PORT: String(sitePort),
    GOMAXPROCS: '2', GOMEMLIMIT: '512MiB' })
  // CVA_RULE_DIR and legacy flags are intentionally absent: exercise the real
  // installed-mode selection of the explicitly supplied user data directory.
  child = spawn(executable, ['-d', userDirectory, '-f', configFile], { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { coreLog = (coreLog + bytes).slice(-65536) })
  child.once('error', error => { failure = error })
  child.once('exit', (code, signal) => { if (!stopping) failure = new Error('Fixture core exited: ' + (code ?? signal)) })
  await eventually(async () => {
    try { return (await call({ socketPath: pipe, route: '/version' })).status === 200 } catch { return false }
  }, 'private desktop connection', 30000)
  if (!windows) assert.equal((await fs.stat(pipe)).mode & 0o777, 0o600, 'Desktop socket must be private')
  await control('status', 'disabled')
  await closedServices()
  assert(await missing(launchFile), 'Disabled startup retained a launch ticket')
  await assertInstallationUntouched()
}
async function openTicket(expectedState = 'ready') {
  await control('open', expectedState)
  if (!windows) assert.equal((await fs.stat(launchFile)).mode & 0o777, 0o600, 'Launch ticket must be private')
  const text = await fs.readFile(launchFile, 'utf8')
  const match = /^\[InternetShortcut\]\r\nURL=(http:\/\/127\.0\.0\.1:([0-9]+)\/open\/([0-9a-f]{64}))\r\n$/.exec(text)
  assert(match, 'Launch file is not the exact one-time local shortcut format')
  assert.equal(Number(match[2]), managementPort, 'Ticket targeted the wrong port')
  const url = new URL(match[1])
  confidential.add(match[1]); confidential.add(match[3]); confidential.add(text)
  if (lastTicket) assert.notEqual(url.href, lastTicket.href, 'Open reused a launch ticket')
  lastTicket = url
  await assertNoLegacyShortcut(userDirectory)
  return url
}
async function consumeTicket(url) {
  assert.equal(url.origin, `http://${local}:${managementPort}`)
  const wrongPort = await call({ port: sitePort, route: url.pathname })
  assert(wrongPort.status >= 400 && wrongPort.status < 500, 'Launch ticket worked on the subscription port')
  assert.equal(wrongPort.headers['set-cookie'], undefined)
  const wrongHost = await call({ port: managementPort, route: url.pathname, headers: { Host: `${local}:${sitePort}` } })
  assert(wrongHost.status >= 400 && wrongHost.status < 500, 'Launch ticket accepted the wrong authority')
  const response = await call({ port: managementPort, route: url.pathname })
  assert.equal(response.status, 303, 'Fresh launch ticket failed')
  assert.equal(new URL(response.headers.location, url).origin, url.origin)
  const cookies = response.headers['set-cookie'] || []
  assert(cookies.length > 0 && cookies.every(value => /;\s*HttpOnly(?:;|$)/i.test(value)), 'Session cookie is not HttpOnly')
  cookie = cookies.map(value => value.split(';', 1)[0]).join('; ')
  confidential.add(cookie)
  for (const value of cookies) confidential.add(value.split(';', 1)[0].split('=').slice(1).join('='))
  const replay = await call({ port: managementPort, route: url.pathname })
  assert(replay.status >= 400 && replay.status < 500, 'Launch ticket was reusable')
  assert.equal(replay.headers['set-cookie'], undefined)
}
async function admin(route, body) {
  const response = await call({ port: managementPort, route, method: body ? 'POST' : 'GET',
    headers: { Cookie: cookie, 'X-Bridge': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined })
  assert.equal(response.status, 200, 'Isolated publisher API request failed')
  return JSON.parse(response.text)
}
function diagnostic(text) {
  for (const value of confidential) if (value) text = text.replaceAll(value, '<redacted>')
  return text.replace(/\/(?:open|s)\/[A-Za-z0-9_-]+/g, '/<private>/<redacted>')
}

try {
  await fs.mkdir(installation); await fs.mkdir(userDirectory)
  await fs.copyFile(source, executable)
  if (!windows) await fs.chmod(executable, 0o700)
  proxyPort = await listen(proxy)
  const ports = new Set([proxyPort])
  const uniquePort = async () => { for (;;) { const port = await reservePort(); if (!ports.has(port)) { ports.add(port); return port } } }
  controllerPort = await uniquePort(); managementPort = await uniquePort(); sitePort = await uniquePort(); mixedPort = await uniquePort()
  await fs.writeFile(configFile, JSON.stringify({
    mode: 'rule', 'mixed-port': mixedPort, 'external-controller': `${local}:${controllerPort}`, [windows ? 'external-controller-pipe' : 'external-controller-unix']: pipe,
    secret, ipv6: false, 'allow-lan': false, 'bind-address': local, 'find-process-mode': 'off', 'geo-auto-update': false,
    tun: { enable: false }, dns: { enable: false }, sniffer: { enable: false }, profile: { 'store-selected': false, 'store-fake-ip': false },
    proxies: [{ name: 'ISOLATED-SELECTED', type: 'http', server: local, port: proxyPort }],
    'proxy-groups': [{ name: 'VERGE-ADAPTIVE', type: 'fallback', proxies: ['ISOLATED-SELECTED', 'DIRECT'],
      'destination-aware': true, 'destination-network': 'control-smoke-' + randomUUID(), 'destination-retest-minutes': 0,
      url: `http://${local}:${proxyPort}/unused-health`, interval: 0, lazy: true }],
    rules: ['MATCH,VERGE-ADAPTIVE'],
  }))
  await startCore()
  assert.equal((await call({ port: controllerPort, route: '/version', headers: { Authorization: 'Bearer ' + secret } })).status, 200)
  assert.equal((await ipc('status', { tcp: true })).status, 404, 'Publisher control leaked onto authenticated TCP')
  for (const overrides of [
    { headers: { 'X-CVA-Desktop': undefined } }, { headers: { 'X-CVA-Desktop': '0' } },
    { headers: { Host: 'example.invalid' } }, { headers: { Origin: 'https://example.invalid' } },
    { headers: { Origin: 'http://localhost' } }, { headers: { Referer: 'https://example.invalid/' } },
    { headers: { 'Content-Type': undefined } }, { headers: { 'Content-Type': 'text/plain' } },
    { method: 'GET' }, { route: '/adaptive/publisher?x=1' },
    { body: '{' }, { body: '{"action":"start","unknown":true}' }, { body: '{"action":"start"}{}' },
  ]) await blocked('start', overrides)
  await blocked('settings', {}); await blocked('arbitrary-action', {})
  checks.push(windows ? 'private-pipe-only' : 'private-unix-socket-only', 'header-origin-referer-method-body-action-gates', 'status-only-ipc-without-credentials')
  await listen(blocker, sitePort)
  await control('start', 'failed')
  assert.equal(await listening(managementPort), false, 'Failed startup leaked a partial management listener')
  await new Promise(resolve => blocker.close(resolve))
  await control('start', 'ready')
  await control('start', 'ready')
  await eventually(async () => await listening(managementPort) && await listening(sitePort), 'both isolated publisher listeners')
  checks.push('occupied-port-failure-and-retry', 'idempotent-start')
  firstTicket = await openTicket()
  await consumeTicket(firstTicket)
  let state = await admin('/api/state')
  assert.equal(state.local, true); assert.equal(state.enabled, false)
  assert.match(state.scope, /^[0-9a-f]{64}$/)
  await admin('/api/action', { action: 'bind', scope: state.scope })
  state = await admin('/api/action', { action: 'settings', site: '', uploadMinutes: 60, pullMinutes: 60, enabled: true })
  assert.equal(state.local, true); assert.equal(state.enabled, true)
  await control('status', 'scheduled')
  const scheduledTicket = await openTicket('scheduled')
  await consumeTicket(scheduledTicket)
  checks.push('one-use-port-bound-shortcut-and-cookie', 'scheduled-status-with-local-only-settings')
  const oldCookie = cookie
  await control('stop', 'disabled')
  await control('status', 'disabled')
  await closedServices()
  assert(await missing(launchFile), 'Stop retained its launch shortcut')
  await assertInstallationUntouched(); await assertNoLegacyShortcut(userDirectory)
  checks.push('stop-closes-both-listeners-and-removes-launch-ticket')
  await startCore()
  await control('start', 'ready')
  const oldSession = await call({ port: managementPort, route: '/api/state', headers: { Cookie: oldCookie, 'X-Bridge': '1' } })
  assert(oldSession.status >= 400 && oldSession.status < 500, 'Stopped session survived a restart')
  const oldLaunch = await call({ port: managementPort, route: firstTicket.pathname })
  assert(oldLaunch.status >= 400 && oldLaunch.status < 500, 'Old launch ticket survived a restart')
  await consumeTicket(await openTicket())
  state = await admin('/api/state')
  assert.equal(state.enabled, false, 'Restart re-enabled scheduled publishing')
  assert.equal(state.local, true)
  await control('status', 'ready')
  await control('stop', 'disabled')
  await closedServices()
  await assertInstallationUntouched(); await assertNoLegacyShortcut(userDirectory)
  checks.push('restart-disabled-and-explicit-start-ready', 'schedule-and-session-not-restored', 'installation-directory-never-written')
  for (const headers of ipcHeaders) for (const value of confidential) {
    if (value) assert(!headers.includes(value), 'IPC response headers exposed a private value')
  }
  result = { ok: true, platform: process.platform, starts, checks, ipcResponses,
    limitations: ['Installation ACLs were not changed; the copied installation was checked for unexpected files',
      'No GUI, browser, portable mode, TUN, system proxy, account, subscription, or external network was exercised',
      'Scheduling state was checked with a 60-minute local-only period; no timed upload was awaited',
      'Ticket single-use behavior was tested; the 60-second expiration deadline was not awaited'] }
} catch (error) {
  console.error('Publisher control acceptance failed: ' + diagnostic(error.stack || String(error)))
  if (coreLog) console.error('Core diagnostic output:\n' + diagnostic(coreLog))
  process.exitCode = 1
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    try { await control('stop', 'disabled') } catch {}
  }
  await stopCore()
  for (const socket of fixtureSockets) socket.destroy()
  for (const server of [proxy, blocker]) if (server.listening) await new Promise(resolve => server.close(resolve))
  assert.equal(path.dirname(temporary), parent)
  assert(path.basename(temporary).startsWith('cva-publisher-control-'))
  await fs.rm(temporary, { recursive: true, force: true })
}
if (result) console.log(JSON.stringify(result, null, 2))
