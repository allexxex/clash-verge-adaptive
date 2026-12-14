import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { independentTLSFixture } from './adaptive-smoke-tls.mjs'

if (process.argv.length !== 3 || process.argv[2] === '--help') {
  console.log('Usage: node scripts/adaptive-smoke-manager.mjs <manager-enabled-core.exe>')
  console.log('Windows only. Requires native Go for ephemeral TLS certificates; CVA_GO may specify its executable.')
  console.log('Uses a random private named pipe, temporary data, and loopback fixtures. No GUI, TUN, system proxy, or real configuration.')
  process.exit(process.argv[2] === '--help' ? 0 : 2)
}
assert.equal(process.platform, 'win32', 'This acceptance test requires Windows named pipes')
const executable = path.resolve(process.argv[2])
assert((await fs.stat(executable)).isFile(), 'Core executable is missing')
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'cva-manager-smoke-'))
const coreDirectory = path.join(temporary, 'core')
const ruleDirectory = path.join(temporary, 'rules')
const configFile = path.join(coreDirectory, 'config.yaml')
const local = '127.0.0.1'
const pipe = '\\\\.\\pipe\\verge-mihomo-adaptive-local-smoke-' + randomUUID()
const secret = randomBytes(24).toString('hex')
const username = 'fixture-' + randomUUID(), password = randomBytes(24).toString('base64url')
const nodeName = 'SELECTED-' + randomUUID(), network = 'isolated-' + randomUUID()
const domains = Object.fromEntries(['learned', 'selected', 'manual', 'expiry', 'fixedProxy', 'fixedDirect', 'shared', 'publisher'].map(key => [key, key.toLowerCase() + '.manager.smoke.test']))
const hosts = new Set(Object.values(domains))
let resolvedConnects = 0, adminCookie, sni
const rejectedHTTPS = tls.createServer({
  SNICallback(name, callback) {
    sni = name
    callback(new Error('Deliberate TLS handshake rejection'))
  },
})
rejectedHTTPS.on('tlsClientError', () => {})
rejectedHTTPS.on('connection', socket => track(socket))
const sockets = new Set(), proxySockets = new Set()
const expected = new Map(), deliveries = new Map()
const fixtureErrors = [], checks = [], observations = []
const confidential = new Set([secret, username, password, nodeName, network, pipe, temporary])
const dns = dgram.createSocket('udp4')
let child, coreFailure, independentTLS, result
let stopping = false, dnsBound = false, coreLog = '', starts = 0
let decoyAttempts = 0, directConnections = 0, proxyAttempts = 0, observedAt = 0
let mixedPort, controllerPort, originPort, selectedPort, proxyPort, decoyPort, managementPort, sitePort

function track(socket, selected = false) {
  sockets.add(socket)
  if (selected) proxySockets.add(socket)
  socket.on('error', () => {})
  socket.once('close', () => { sockets.delete(socket); proxySockets.delete(socket) })
}
async function listen(server, port = 0) {
  server.listen(port, local)
  await once(server, 'listening')
  return server.address().port
}
async function availablePort() {
  const server = net.createServer()
  const port = await listen(server)
  await new Promise(resolve => server.close(resolve))
  return port
}
async function eventually(check, description, timeout = 15000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (coreFailure) throw coreFailure
    const value = await check()
    if (value) return value
    await delay(75)
  }
  throw new Error('Timed out waiting for ' + description)
}
function request(route, method = 'GET', body, tcp = false, raw = false) {
  return new Promise((resolve, reject) => {
    const content = body === undefined ? undefined : raw ? body : JSON.stringify(body)
    const headers = { ...(tcp ? { Authorization: 'Bearer ' + secret } : {}),
      ...(content === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(content) }) }
    const req = http.request({ ...(tcp ? { hostname: local, port: controllerPort } : { socketPath: pipe }),
      path: route, method, headers, agent: false, signal: AbortSignal.timeout(15000) }, response => {
      const chunks = []
      let size = 0
      response.on('data', bytes => { size += bytes.length; if (size > 4 * 1024 * 1024) req.destroy(new Error('Oversized local response')); else chunks.push(bytes) })
      response.once('error', reject)
      response.once('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString() }))
    })
    req.once('error', reject)
    req.end(content)
  })
}
async function manager(command = { action: 'status' }, error = '') {
  const response = await request('/adaptive/manager', 'POST', command)
  assert.equal(response.status, 200, 'Private manager request failed')
  assert.equal(response.headers['cache-control'], 'no-store')
  const state = JSON.parse(response.text)
  assert.equal(state.capabilities?.protocol, 2, 'Manager protocol 2 is required')
  assert.equal(state.error || '', error, 'Unexpected manager error')
  assert(Number.isSafeInteger(state.revision), 'Revision is not an exact JavaScript integer')
  return state
}
async function edit(action, extra = {}, error = '') {
  const state = await manager()
  return manager({ action, scope: state.scope, revision: state.revision, ...extra }, error)
}
async function controller(route, method = 'GET') {
  const response = await request(route, method)
  assert(response.status >= 200 && response.status < 300, 'Local pipe controller request failed')
  return response.text ? JSON.parse(response.text) : null
}
function application(via) {
  return http.createServer((req, response) => {
    const token = req.url?.slice(1)
    if (req.method !== 'POST' || !expected.has(token)) {
      fixtureErrors.push('Unexpected application request'); response.writeHead(400).end(); return
    }
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('error', () => fixtureErrors.push('Application stream failed'))
    req.on('end', () => {
      const rows = deliveries.get(token) || []
      rows.push({ via, payload: Buffer.concat(chunks).toString(), response })
      deliveries.set(token, rows)
    })
  })
}
const origin = application('DIRECT'), selectedApplication = application('SELECTED')
origin.on('connection', socket => { track(socket); directConnections++ })
const proxy = http.createServer((_req, res) => { fixtureErrors.push('Proxy expected CONNECT'); res.writeHead(400).end() })
proxy.on('connection', socket => track(socket, true))
const decoy = net.createServer(socket => { decoyAttempts++; socket.destroy() })

async function stopCore() {
  stopping = true
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'close')
    child.kill('SIGTERM')
    await Promise.race([closed, delay(2500)])
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
  for (const socket of proxySockets) socket.destroy()
}
async function startCore() {
  if (child && !coreFailure) await controller('/cache/destination/sync', 'POST')
  await stopCore()
  stopping = false; coreFailure = undefined; starts++
  const env = { ...process.env }
  // Inherited publisher settings must never select a real profile or origin.
  for (const key of Object.keys(env)) if (key.startsWith('CVA_')) delete env[key]
  Object.assign(env, { CVA_RULE_DIR: ruleDirectory, CVA_RULE_PORT: String(managementPort),
    CVA_SITE_PORT: String(sitePort), GOMAXPROCS: '2', GOMEMLIMIT: '512MiB' })
  child = spawn(executable, ['-d', coreDirectory, '-f', configFile], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { coreLog = (coreLog + bytes).slice(-65536) })
  child.once('error', error => { coreFailure = error })
  child.once('exit', (code, signal) => { if (!stopping) coreFailure = new Error('Core exited: ' + (code ?? signal)) })
  await eventually(async () => { try { return (await request('/version')).status === 200 } catch { return false } }, 'private pipe startup', 30000)
  const version = await controller('/version')
  assert(version.capabilities?.includes('destination-persistence-v4'))
  let state = await eventually(async () => { const value = await manager(); return value.active && value.capabilities.publisher && value }, 'active adaptive source')
  assert.match(state.scope, /^[a-f0-9]{64}$/)
  assert.equal(state.node, nodeName)
  assert.equal(state.historyRetentionHours, 72)
  assert.equal(state.historyError || '', '')
  confidential.add(state.scope)
  if (state.publisher?.consoleURL) confidential.add(state.publisher.consoleURL)
  assert.equal(state.publisher?.local, true, 'Fixture publisher must use its local origin')
  assert.equal(state.publisher?.enabled, false, 'Fixture must not enable scheduled publishing')
  {
    const url = new URL(state.publisher.consoleURL)
    assert.equal(url.origin, `http://${local}:${managementPort}`)
    assert.match(url.pathname, /^\/open\/[A-Za-z0-9_-]+$/)
    confidential.add(url.pathname.split('/').at(-1))
    const login = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
    assert.equal(login.status, 303)
    assert.equal(new URL(login.headers.get('location'), url).origin, url.origin)
    const cookie = login.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    assert(cookie, 'Local fixture publisher did not establish a session'); confidential.add(cookie)
    adminCookie = cookie
    if (state.publisher.bound !== state.scope) {
    const bound = await fetch(url.origin + '/api/action', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Cookie: cookie, 'X-Bridge': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'bind', scope: state.scope }) })
    assert(bound.ok, 'Unable to bind the temporary publisher to the fixture scope')
    state = await manager()
    assert.equal(state.publisher.bound, state.scope)
    }
  }
  await eventually(() => new Promise(resolve => {
    const socket = net.connect(mixedPort, local)
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
  }), 'isolated mixed listener')
  return { version: version.version, state }
}
async function publishAction(body, status = 200) {
  const response = await fetch(`http://${local}:${managementPort}/api/action`, {
    method: 'POST', signal: AbortSignal.timeout(20000), redirect: 'error',
    headers: { Cookie: adminCookie, 'X-Bridge': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  assert.equal(response.status, status)
  return response.json()
}
async function exchange(host, port, via, decisions) {
  const token = randomUUID(), payload = 'synthetic-private-body-' + randomUUID()
  confidential.add(token); confidential.add(payload)
  expected.set(token, { host, port, payload })
  const before = (await manager()).history.find(row => row.domain === host && row.port === port && row.network === 'tcp')?.count || 0
  observedAt = Date.now()
  let socket, failure
  const completed = (async () => {
    const req = http.request({ hostname: local, port: mixedPort, method: 'CONNECT', path: `${host}:${port}`,
      agent: false, signal: AbortSignal.timeout(10000) })
    const connected = once(req, 'connect'); req.end()
    const [response, stream] = await connected; socket = stream
    assert.equal(response.statusCode, 200)
    track(socket)
    const body = new Promise((resolve, reject) => {
      let received = ''
      socket.on('data', bytes => { received += bytes.toString(); if (received.length > 8192) socket.destroy(new Error('Oversized application response')) })
      socket.once('error', reject)
      socket.once('close', () => reject(new Error('Application connection closed early')))
      socket.once('end', () => { const index = received.indexOf('\r\n\r\n'); if (index < 0) reject(new Error('Missing application response')); else resolve(received.slice(index + 4)) })
      socket.setTimeout(9000, () => socket.destroy(new Error('Application response timeout')))
    })
    socket.write(`POST /${token} HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`)
    return body
  })()
  completed.catch(error => { failure = error })
  try {
    const rows = await eventually(() => { if (failure) throw failure; return deliveries.get(token) }, 'single application delivery')
    assert.equal(rows.length, 1, 'Business request was delivered more than once')
    assert.equal(rows[0].via, via); assert.equal(rows[0].payload, payload)
    const connection = await eventually(async () => ((await controller('/connections')).connections ?? []).find(row => row.metadata.host === host && Number(row.metadata.destinationPort) === port), 'live connection decision')
    assert(connection.chains.includes(via === 'DIRECT' ? 'DIRECT' : nodeName))
    assert(connection.chains.every(name => ['DIRECT', nodeName, 'VERGE-ADAPTIVE'].includes(name)), 'A third proxy was selected')
    const history = await eventually(async () => (await manager()).history.find(row => row.domain === host && row.port === port && row.count === before + 1), 'manager observation')
    assert.equal(history.failed, false)
    assert.equal(history.chosen, via === 'DIRECT' ? 'DIRECT' : nodeName)
    assert(decisions.includes(history.decision), 'Unexpected history decision: ' + history.decision)
    if (history.decision !== 'fixed-rule') assert.equal(connection.destinationDecision, history.decision)
    rows[0].response.writeHead(200, { 'Content-Length': token.length, Connection: 'close' }).end(token)
    assert.equal(await completed, token)
    observations.push({ host, port, via, decision: history.decision })
    await eventually(async () => !((await controller('/connections')).connections ?? []).some(row => row.id === connection.id), 'connection cleanup')
  } finally { socket?.destroy() }
}
function findRule(state, domain) { return state.rules.find(rule => rule.domain === domain) }
function safeDiagnostic(text) {
  for (const value of confidential) text = text.replaceAll(value, '<redacted>')
  return text.replace(/\/(open|s)\/[A-Za-z0-9_-]+/g, '/$1/<redacted>')
}

try {
  await fs.mkdir(coreDirectory); await fs.mkdir(ruleDirectory)
  independentTLS = await independentTLSFixture()
  dns.on('error', () => fixtureErrors.push('Local DNS failed'))
  dns.on('message', (query, from) => {
    try {
      assert(query.length >= 17 && query.readUInt16BE(4) === 1)
      let offset = 12
      const labels = []
      while (query[offset]) { const length = query[offset++]; assert(length <= 63 && offset + length < query.length); labels.push(query.subarray(offset, offset + length).toString('ascii')); offset += length }
      offset++
      assert(hosts.has(labels.join('.')), 'DNS escaped the synthetic target set')
      const answer = query.readUInt16BE(offset) === 1
      const header = Buffer.alloc(12)
      header.writeUInt16BE(query.readUInt16BE(0)); header.writeUInt16BE(0x8180, 2); header.writeUInt16BE(1, 4); header.writeUInt16BE(answer ? 1 : 0, 6)
      dns.send(Buffer.concat([header, query.subarray(12, offset + 4), answer ? Buffer.from('c00c000100010000001e00047f000001', 'hex') : Buffer.alloc(0)]), from.port, from.address)
    } catch { fixtureErrors.push('Unexpected local DNS question') }
  })
  dns.bind(0, local); await once(dns, 'listening'); dnsBound = true
  originPort = await listen(origin); proxyPort = await listen(proxy); decoyPort = await listen(decoy)
  const rejectedPort = await listen(rejectedHTTPS)
  const reserved = new Set([originPort, proxyPort, decoyPort, rejectedPort])
  const uniquePort = async () => { for (;;) { const port = await availablePort(); if (!reserved.has(port)) { reserved.add(port); return port } } }
  selectedPort = await uniquePort(); mixedPort = await uniquePort(); controllerPort = await uniquePort()
  managementPort = await uniquePort(); sitePort = await uniquePort()
  proxy.on('connect', (req, socket, head) => {
    proxyAttempts++
    if (req.headers['proxy-authorization'] !== 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')) {
      fixtureErrors.push('Selected proxy credentials changed'); socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'); return
    }
    if (req.url === `${local}:${selectedPort}`) { socket.destroy(); return }
    if (req.url === 'www.gstatic.com:443') { independentTLS.accept(socket, head); return }
    const split = req.url?.lastIndexOf(':'), host = req.url?.slice(0, split), port = Number(req.url?.slice(split + 1))
    if (host === local && port === originPort) resolvedConnects++
    else if (head.length || !hosts.has(host) || ![originPort, selectedPort].includes(port)) {
      fixtureErrors.push('Unexpected proxy target or premature business payload'); socket.destroy(); return
    }
    const timer = setTimeout(() => {
      if (socket.destroyed) return
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      selectedApplication.emit('connection', socket)
    }, port === originPort ? 150 : 0)
    socket.once('close', () => clearTimeout(timer))
  })
  const localDNS = `udp://${local}:${dns.address().port}`
  await fs.writeFile(configFile, JSON.stringify({
    mode: 'rule', 'mixed-port': mixedPort, 'external-controller': `${local}:${controllerPort}`,
    hosts: { [domains.shared]: local }, 'external-controller-pipe': pipe, secret, ipv6: false, 'allow-lan': false, 'bind-address': local,
    'find-process-mode': 'off', 'geo-auto-update': false, tun: { enable: false },
    tls: { 'custom-certifactes': [independentTLS.certificate] }, profile: { 'store-selected': false, 'store-fake-ip': false },
    dns: { enable: true, ipv6: false, 'use-hosts': false, 'use-system-hosts': false,
      nameserver: [localDNS], 'default-nameserver': [localDNS], 'direct-nameserver': [localDNS], 'proxy-server-nameserver': [localDNS], fallback: [] },
    proxies: [{ name: nodeName, type: 'http', server: local, port: proxyPort, username, password },
      { name: 'UNSELECTED', type: 'http', server: local, port: decoyPort }],
    'proxy-groups': [{ name: 'VERGE-ADAPTIVE', type: 'fallback', proxies: [nodeName, 'DIRECT'],
      'destination-aware': true, 'destination-network': network, 'destination-retest-minutes': 0,
      url: `http://${local}:${selectedPort}/health`, interval: 0, lazy: true }],
    rules: [`DOMAIN,${domains.fixedProxy},${nodeName}`, `DOMAIN,${domains.fixedDirect},DIRECT`, 'MATCH,VERGE-ADAPTIVE'],
  }))
  const first = await startCore()
  assert.equal((await request('/version', 'GET', undefined, true)).status, 200)
  assert.equal((await request('/adaptive/manager', 'POST', { action: 'status' }, true)).status, 404, 'Manager was exposed on authenticated TCP')
  assert.equal((await request('/adaptive/manager')).status, 404)
  assert.equal((await request('/adaptive/manager?x=1', 'POST', { action: 'status' })).status, 404)
  for (const body of ['{', '{"action":"status","unknown":true}', '{"action":"status"}{}', ' '.repeat(131073)]) {
    assert.equal((await request('/adaptive/manager', 'POST', body, false, true)).status, 400)
  }
  checks.push('protocol-2-private-pipe-and-tcp-exclusion', 'strict-command-decoding')
  await exchange(domains.learned, originPort, 'DIRECT', ['race'])
  await exchange(domains.selected, selectedPort, 'SELECTED', ['race'])
  checks.push('real-direct-and-selected-learning')
  let state = await manager()
  await manager({ action: 'upsert', scope: '0'.repeat(64), revision: state.revision,
    rule: { domain: domains.manual, match: 'suffix', action: 'PROXY' } }, 'scope-changed')
  const oldRevision = state.revision
  state = await edit('upsert', { rule: { domain: domains.manual, match: 'suffix', action: 'PROXY' } })
  const manualID = findRule(state, domains.manual).id
  assert.equal(findRule(state, domains.manual).publication, 'local-only')
  assert.notEqual(state.revision, oldRevision)
  await manager({ action: 'delete', scope: state.scope, revision: oldRevision, id: manualID }, 'revision-conflict')
  assert.equal(findRule(await manager(), domains.manual).action, 'PROXY')
  await exchange(domains.manual, originPort, 'SELECTED', ['manual-proxy'])
  state = await edit('upsert', { rule: { id: manualID, domain: domains.manual, match: 'suffix', action: 'DIRECT' } })
  await exchange(domains.manual, originPort, 'DIRECT', ['manual-direct'])
  state = await edit('delete', { id: manualID }); assert(!findRule(state, domains.manual)); assert(state.canUndo)
  await exchange(domains.manual, originPort, 'DIRECT', ['race'])
  state = await edit('undo'); assert.equal(findRule(state, domains.manual).id, manualID); assert(!state.canUndo)
  await exchange(domains.manual, originPort, 'DIRECT', ['manual-direct'])
  checks.push('scope-and-stale-revision-rejected', 'local-upsert-update-delete-undo', 'manual-direct-and-proxy-business-routing')
  const expiresAt = Math.floor(Date.now() / 1000) + 4
  await edit('upsert', { rule: { domain: domains.expiry, match: 'exact', port: originPort, action: 'PROXY', expiresAt } })
  await exchange(domains.expiry, originPort, 'SELECTED', ['manual-proxy'])
  await delay(Math.max(0, expiresAt * 1000 - Date.now() + 100))
  await exchange(domains.expiry, originPort, 'DIRECT', ['race'])
  checks.push('expired-rule-stops-overriding-business-routing')
  await edit('upsert', { rule: { domain: domains.fixedProxy, match: 'suffix', action: 'DIRECT' } })
  await edit('upsert', { rule: { domain: domains.fixedDirect, match: 'suffix', action: 'PROXY' } })
  await exchange(domains.fixedProxy, originPort, 'SELECTED', ['fixed-rule'])
  await exchange(domains.fixedDirect, originPort, 'DIRECT', ['fixed-rule'])
  checks.push('fixed-rules-precede-manager-overrides')
  state = await edit('upsert', { rule: { domain: domains.shared, match: 'exact', port: originPort, action: 'PROXY' } })
  const sharedID = findRule(state, domains.shared).id
  assert(sharedID.startsWith('shared:')); assert.equal(findRule(state, domains.shared).publication, 'shared')
  await exchange(domains.shared, originPort, 'SELECTED', ['manual-proxy'])
  assert.equal(resolvedConnects, 1, 'hosts override should dial the IP via the selected proxy')
  await edit('upsert', { rule: { id: sharedID, domain: domains.shared, match: 'exact', port: originPort, action: 'DIRECT' } })
  await exchange(domains.shared, originPort, 'DIRECT', ['manual-direct'])
  state = await edit('delete', { id: sharedID }); assert(!findRule(state, domains.shared))
  state = await edit('undo'); assert.equal(findRule(state, domains.shared).action, 'DIRECT')
  await edit('upsert', { rule: { domain: 'chatgpt.com', match: 'exact', port: 443, action: 'DIRECT' } }, 'protected-domain')
  checks.push('shared-rule-update-delete-undo', 'protected-domain-rejected')
  const directBeforeProbe = directConnections
  state = await edit('probe', { domain: 'www.gstatic.com', port: 443, includeDirect: false })
  assert.equal(state.probe?.method, 'tls-handshake'); assert.equal(state.probe.proxy.successes, 3)
  assert.equal(state.probe.proxy.total, 3); assert(!state.probe.direct)
  assert.equal(directConnections, directBeforeProbe, 'Selected-only probe opened a direct connection')
  independentTLS.verify()
  checks.push('selected-only-three-trusted-tls-samples-without-business-data')
  const receipt = await publishAction({ action: 'publish', scope: state.scope })
  assert.match(receipt.syncUserId, /^[0-9A-F]{12}$/)
  assert(Number.isFinite(Date.parse(receipt.syncedAt)))
  const beforeRestart = await manager()
  assert.equal(beforeRestart.publisher.syncUserId, receipt.syncUserId)
  assert.equal(beforeRestart.publisher.syncedAt, receipt.syncedAt)
  const historyFile = path.join(coreDirectory, 'adaptive-connection-history.bin')
  // Node terminates a Windows child forcibly; allow the production three-second
  // history flush before restart, then verify every restored count independently.
  await delay(3300)
  await eventually(async () => { try { return (await fs.stat(historyFile)).mtimeMs >= observedAt } catch (error) { if (error.code === 'ENOENT') return false; throw error } }, 'durable encrypted history')
  const historyBytes = await fs.readFile(historyFile)
  for (const host of hosts) assert(!historyBytes.includes(Buffer.from(host)), 'History file exposed plaintext domains')
  const restarted = await startCore()
  assert.equal(restarted.state.scope, beforeRestart.scope)
  assert.equal(restarted.state.publisher.syncedAt, receipt.syncedAt)
  assert.equal(restarted.state.publisher.syncUserId, receipt.syncUserId)
  assert.equal(restarted.state.revision, beforeRestart.revision)
  assert.equal(findRule(restarted.state, domains.manual).action, 'DIRECT')
  assert.equal(findRule(restarted.state, domains.shared).action, 'DIRECT')
  assert(!restarted.state.canUndo, 'Undo history unexpectedly survived restart')
  for (const row of beforeRestart.history.filter(item => item.count > 0)) {
    const restored = restarted.state.history.find(item => item.domain === row.domain && item.port === row.port)
    assert(restored && restored.count === row.count, 'Observed history was not restored')
  }
  await exchange(domains.learned, originPort, 'DIRECT', ['disk-cache'])
  await exchange(domains.manual, originPort, 'DIRECT', ['manual-direct'])
  await exchange(domains.shared, originPort, 'DIRECT', ['manual-direct'])
  checks.push('encrypted-history-and-both-rule-kinds-restored', 'learned-choice-restored-from-disk')
  state = await edit('clear-history')
  assert(state.history.every(row => !row.count), 'Clear history retained observations')
  assert.equal(findRule(state, domains.manual).action, 'DIRECT')
  checks.push('clear-history-preserves-rules')
  await publishAction({action: 'withdraw', scope: state.scope, host: domains.shared, port: originPort})
  await exchange(domains.shared, originPort, 'SELECTED', ['manual-proxy'])
  assert.equal(resolvedConnects, 2)
  checks.push('hosts-preserves-shared-direct-proxy-withdrawal-and-dial-ip')
  // main.go deliberately exits if net.DefaultResolver is used. Exercise the
  // exact publisher stack via real DNS on loopback, including a rejected TLS
  // handshake, and require both the original hostname and a surviving core.
  await publishAction({ action: 'settings', site: `https://${domains.publisher}:${rejectedPort}`,
    uploadMinutes: 5, pullMinutes: 60, enabled: false, writeToken: randomBytes(32).toString('hex'), readToken: randomBytes(32).toString('hex') })
  await publishAction({action: 'publish', scope: state.scope}, 400)
  assert.equal(sni, domains.publisher)
  const switched = await manager()
  assert.equal(switched.active, true)
  assert(!switched.publisher.syncUserId && !switched.publisher.syncedAt)
  assert(switched.publisher.error)
  checks.push('protocol-2-sync-receipt-restart-and-site-change')
  checks.push('publisher-domain-uses-core-dns-sni-tls-failure-nonfatal')
  assert.equal(decoyAttempts, 0, 'An unselected node received a connection')
  assert.equal(deliveries.size, expected.size)
  for (const [token, rows] of deliveries) { assert.equal(rows.length, 1); assert.equal(rows[0].payload, expected.get(token).payload) }
  assert.deepEqual(fixtureErrors, [])
  independentTLS.verify()
  result = { ok: true, platform: process.platform, protocol: 2, coreVersion: first.version, starts,
    requests: expected.size, applicationDeliveries: deliveries.size, unselectedAttempts: decoyAttempts,
    selectedConnects: proxyAttempts, tls: independentTLS.stats, checks, observations,
    limitations: ['No GUI or TUN test', 'Private pipe exercised as its owner; no second-user ACL test', 'No real subscriptions or external services'] }
} catch (error) {
  console.error('Manager acceptance failed: ' + safeDiagnostic(error.stack || String(error)))
  if (coreLog) console.error('Core diagnostic output:\n' + safeDiagnostic(coreLog))
  process.exitCode = 1
} finally {
  await stopCore()
  independentTLS?.close()
  for (const socket of sockets) socket.destroy()
  for (const server of [origin, selectedApplication, proxy, decoy, rejectedHTTPS]) {
    server.closeAllConnections?.()
    if (server.listening) await new Promise(resolve => server.close(resolve))
  }
  if (dnsBound) await new Promise(resolve => dns.close(resolve))
  assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()))
  assert(path.basename(temporary).startsWith('cva-manager-smoke-'))
  await fs.rm(temporary, { recursive: true, force: true })
}
if (result) console.log(JSON.stringify(result, null, 2))
