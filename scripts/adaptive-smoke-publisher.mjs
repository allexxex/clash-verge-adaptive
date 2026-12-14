import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { independentTLSFixture } from './adaptive-smoke-tls.mjs'

if (process.argv.length !== 3 || process.argv[2] === '--help') {
  console.log('Usage: node scripts/adaptive-smoke-publisher.mjs <publisher-enabled-core>')
  console.log('Requires native Go for ephemeral certificates; optional CVA_GO=<go executable>')
  console.log('Optional: CVA_PUBLISH_INTERVAL_TEST=1 verifies real one-minute publishing and revocation deadlines')
  console.log('Uses only temporary data, local HTTP/TLS fixtures and loopback listeners. No GUI, TUN or system proxy.')
  process.exit(process.argv[2] === '--help' ? 0 : 2)
}
const core = path.resolve(process.argv[2])
assert((await fs.stat(core)).isFile())
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'cva-publisher-smoke-'))
const coreDirectory = path.join(temporary, 'core')
const ruleDirectory = path.join(temporary, 'rules')
const local = '127.0.0.1'
const secret = randomBytes(24).toString('hex')
const username = 'fixture-user-' + randomUUID()
const password = randomBytes(24).toString('base64url')
const nodeName = 'PRIVATE-NODE-' + randomUUID()
const networkLabel = 'private-fixture-network-' + randomUUID()
const timedPublishing = process.env.CVA_PUBLISH_INTERVAL_TEST === '1'
const confidential = new Set([secret, username, password, nodeName, networkLabel])
const hosts = new Set(['unbound', 'direct', 'selected', 'ack-close', 'offline', 'timed', 'revoked'].map(name => `${name}.publisher.smoke.test`))
const expected = new Map()
const delivered = new Map()
const sockets = new Set()
const proxySockets = new Set()
const fixtureErrors = []
const decisions = []
const checks = []
const dns = dgram.createSocket('udp4')
let dnsBound = false
let independentTLS
let proxyMode = 'available'
let directConnections = 0
let directBytes = 0
let decoyAttempts = 0
let authenticationChecks = 0
let child
let coreFailure
let stopping = false
let coreLog = ''
let starts = 0
let expectedFailures = 0
let cookie = ''
let adminBase
let timedPublishElapsedMs
let revocationObservedMs
let result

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
async function eventually(check, description, timeout = 15000, interval = 50) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (coreFailure) throw coreFailure
    const value = await check()
    if (value) return value
    await delay(interval)
  }
  throw new Error('Timed out waiting for ' + description)
}
function application(via) {
  return http.createServer((request, response) => {
    const token = request.url?.slice(1)
    if (!expected.has(token) || request.method !== 'POST') {
      fixtureErrors.push('Unexpected application request'); response.writeHead(400).end(); return
    }
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('error', () => fixtureErrors.push('Application stream failed'))
    request.on('end', () => {
      const rows = delivered.get(token) || []
      rows.push({ via, payload: Buffer.concat(chunks).toString(), response })
      delivered.set(token, rows)
    })
  })
}
const origin = application('DIRECT')
origin.on('connection', socket => {
  track(socket); directConnections++
  socket.on('data', bytes => { directBytes += bytes.length })
})
const selectedApplication = application('SELECTED')
const proxy = http.createServer((_request, response) => { fixtureErrors.push('Proxy expected CONNECT'); response.writeHead(400).end() })
proxy.on('connection', socket => track(socket, true))
const decoy = net.createServer(socket => { decoyAttempts++; socket.destroy() })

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
function assertPrivate(text) {
  for (const value of confidential) assert(!text.includes(value), 'Published artifact exposed a private fixture value')
  for (const item of expected.values()) assert(!text.includes(item.payload), 'Published artifact exposed application payload')
  assert(!/\[(Proxy|Proxy Group|Host|MITM|Script|URL Rewrite)\]/i.test(text), 'Subscription contains a non-rule section')
}
function safeDiagnostic(text) {
  for (const value of confidential) text = text.replaceAll(value, '<redacted>')
  return text.replace(/\/(open|s)\/[A-Za-z0-9_-]+/g, '/$1/<redacted>')
}

try {
  await fs.mkdir(coreDirectory)
  await fs.mkdir(ruleDirectory)
  independentTLS = await independentTLSFixture()
  dns.on('error', () => fixtureErrors.push('Local DNS failed'))
  dns.on('message', (query, from) => {
    try {
      assert(query.length >= 17 && query.readUInt16BE(4) === 1)
      let offset = 12
      const labels = []
      while (query[offset]) {
        const size = query[offset++]
        assert(size <= 63 && offset + size < query.length)
        labels.push(query.subarray(offset, offset + size).toString('ascii')); offset += size
      }
      offset++
      assert(hosts.has(labels.join('.')), 'DNS escaped the local fixture')
      const answer = query.readUInt16BE(offset) === 1
      const header = Buffer.alloc(12)
      header.writeUInt16BE(query.readUInt16BE(0)); header.writeUInt16BE(0x8180, 2)
      header.writeUInt16BE(1, 4); header.writeUInt16BE(answer ? 1 : 0, 6)
      dns.send(Buffer.concat([header, query.subarray(12, offset + 4),
        answer ? Buffer.from('c00c000100010000001e00047f000001', 'hex') : Buffer.alloc(0)]), from.port, from.address)
    } catch { fixtureErrors.push('Unexpected local DNS question') }
  })
  dns.bind(0, local)
  await once(dns, 'listening'); dnsBound = true
  const originPort = await listen(origin)
  const selectedPort = await availablePort()
  const proxyPort = await listen(proxy)
  const decoyPort = await listen(decoy)
  const mixedPort = await availablePort()
  const controllerPort = await availablePort()
  const managementPort = await availablePort()
  const sitePort = await availablePort()
  assert.equal(new Set([originPort, selectedPort, proxyPort, decoyPort, mixedPort, controllerPort, managementPort, sitePort]).size, 8)
  adminBase = `http://${local}:${managementPort}`
  proxy.on('connect', (request, socket, head) => {
    authenticationChecks++
    if (request.headers['proxy-authorization'] !== 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64')) {
      fixtureErrors.push('Proxy authentication changed or was omitted')
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'); return
    }
    if (request.url === `${local}:${selectedPort}`) return socket.destroy()
    const independent = request.url === 'www.gstatic.com:443'
    const host = request.url?.slice(0, request.url.lastIndexOf(':'))
    const port = Number(request.url?.slice(request.url.lastIndexOf(':') + 1))
    if (head.length || (!independent && (!hosts.has(host) || ![originPort, selectedPort].includes(port)))) {
      fixtureErrors.push('Unexpected proxy target or premature payload'); socket.destroy(); return
    }
    if (proxyMode === 'ack-close') { socket.end('HTTP/1.1 200 Connection Established\r\n\r\n'); return }
    if (independent) return independentTLS.accept(socket, head)
    const timer = setTimeout(() => {
      if (socket.destroyed) return
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      selectedApplication.emit('connection', socket)
    }, port === originPort ? 150 : 0)
    socket.once('close', () => clearTimeout(timer))
  })
  const setProxy = async mode => {
    proxyMode = mode
    for (const socket of proxySockets) socket.destroy()
    if (mode === 'offline' && proxy.listening) await new Promise(resolve => proxy.close(resolve))
    else if (mode !== 'offline' && !proxy.listening) await listen(proxy, proxyPort)
  }
  const localDNS = `udp://${local}:${dns.address().port}`
  const config = path.join(coreDirectory, 'config.yaml')
  await fs.writeFile(config, JSON.stringify({
    mode: 'rule', 'mixed-port': mixedPort, 'external-controller': `${local}:${controllerPort}`, secret,
    ipv6: false, 'allow-lan': false, 'bind-address': local, 'find-process-mode': 'off', 'geo-auto-update': false,
    tun: { enable: false }, tls: { 'custom-certifactes': [independentTLS.certificate] },
    profile: { 'store-selected': false, 'store-fake-ip': false },
    dns: { enable: true, ipv6: false, 'use-hosts': false, 'use-system-hosts': false,
      nameserver: [localDNS], 'default-nameserver': [localDNS], 'direct-nameserver': [localDNS],
      'proxy-server-nameserver': [localDNS], fallback: [] },
    proxies: [{ name: nodeName, type: 'http', server: local, port: proxyPort, username, password },
      { name: 'UNSELECTED', type: 'http', server: local, port: decoyPort }],
    'proxy-groups': [{ name: 'VERGE-ADAPTIVE', type: 'fallback', proxies: [nodeName, 'DIRECT'],
      'destination-aware': true, 'destination-network': networkLabel, 'destination-retest-minutes': 0,
      url: `http://${local}:${selectedPort}/health`, interval: 0, lazy: true }],
    rules: ['MATCH,VERGE-ADAPTIVE'],
  }))
  const controller = async (route, method = 'GET') => {
    const response = await fetch(`http://${local}:${controllerPort}${route}`, {
      method, headers: { Authorization: 'Bearer ' + secret }, signal: AbortSignal.timeout(5000), redirect: 'error',
    })
    assert(response.ok, 'Local core controller failed')
    return response.status === 204 ? null : response.json()
  }
  const admin = async (route, body) => {
    const response = await fetch(adminBase + route, { method: body ? 'POST' : 'GET', redirect: 'error',
      headers: { Cookie: cookie, 'X-Bridge': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000) })
    assert(response.ok, 'Local publisher request failed: ' + route + ' (' + response.status + ')')
    if (response.status === 204) return null
    const text = await response.text()
    return text ? JSON.parse(text) : null
  }
  const state = () => admin('/api/state')
  const action = async (name, extra = {}) => {
    const current = await state()
    assert.match(current.scope, /^[a-f0-9]{64}$/)
    return admin('/api/action', { action: name, ...(name !== 'revoke' ? { scope: current.scope } : {}), ...extra })
  }
  const start = async () => {
    if (child && !coreFailure) await controller('/cache/destination/sync', 'POST')
    await stopCore()
    stopping = false; coreFailure = undefined; starts++
    child = spawn(core, ['-d', coreDirectory, '-f', config], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CVA_RULE_DIR: ruleDirectory, CVA_RULE_PORT: String(managementPort), CVA_SITE_PORT: String(sitePort) } })
    for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { coreLog = (coreLog + bytes).slice(-65536) })
    child.once('error', error => { coreFailure = error })
    child.once('exit', (code, signal) => { if (!stopping) coreFailure = new Error('Core exited: ' + (code ?? signal)) })
    const version = await eventually(async () => { try { return await controller('/version') } catch { return null } }, 'local core startup', 30000)
    assert(version.capabilities?.includes('destination-persistence-v4'))
    await eventually(() => new Promise(resolve => {
      const socket = net.connect(mixedPort, local)
      socket.once('connect', () => { socket.destroy(); resolve(true) }); socket.once('error', () => resolve(false))
    }), 'mixed proxy listener')
    const openURL = await eventually(async () => {
      try {
        const text = await fs.readFile(path.join(ruleDirectory, 'admin.url'), 'utf8')
        const value = text.match(/^URL=(.+)$/m)?.[1].trim()
        if (!value) return null
        const url = new URL(value)
        assert.equal(url.origin, adminBase); assert.match(url.pathname, /^\/open\/[A-Za-z0-9_-]+$/)
        // A force-stopped fixture can leave the previous process's shortcut on disk.
        if (confidential.has(url.pathname.split('/').at(-1))) return null
        return url
      } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    }, 'local publisher shortcut')
    confidential.add(openURL.pathname.split('/').at(-1))
    const response = await eventually(async () => {
      try { return await fetch(openURL, { redirect: 'manual', signal: AbortSignal.timeout(3000) }) } catch { return null }
    }, 'publisher authentication')
    assert([302, 303, 307].includes(response.status), 'Publisher shortcut did not issue a local redirect')
    assert.equal(new URL(response.headers.get('location'), adminBase).origin, adminBase)
    cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    assert(cookie, 'Publisher shortcut did not establish a session')
    confidential.add(cookie)
    for (const part of cookie.split('; ')) confidential.add(part.slice(part.indexOf('=') + 1))
    await eventually(async () => { const value = await state(); return /^[a-f0-9]{64}$/.test(value.scope) && value }, 'active learning scope')
    return version.version
  }
  const exchange = async (host, port, via, expectedDecision) => {
    const token = randomUUID(), payload = 'private-application-' + randomUUID()
    expected.set(token, { host, port, payload }); confidential.add(token)
    const before = { direct: directConnections, bytes: directBytes }
    let socket, failure
    const completed = (async () => {
      const request = http.request({ hostname: local, port: mixedPort, method: 'CONNECT', path: `${host}:${port}`,
        agent: false, signal: AbortSignal.timeout(6500) })
      const connected = once(request, 'connect'); request.end()
      const [response, stream] = await connected; socket = stream
      assert.equal(response.statusCode, 200)
      const body = new Promise((resolve, reject) => {
        let received = ''
        socket.on('data', bytes => { received += bytes.toString(); if (received.length > 8192) socket.destroy(new Error('Unexpected response size')) })
        socket.once('error', reject)
        socket.once('close', () => reject(new Error('Tunnel closed before response')))
        socket.once('end', () => {
          const separator = received.indexOf('\r\n\r\n')
          if (separator < 0) reject(new Error('Tunnel ended without application response'))
          else resolve(received.slice(separator + 4))
        })
        socket.setTimeout(6000, () => socket.destroy(new Error('Application response timeout')))
      })
      socket.write(`POST /${token} HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`)
      return body
    })()
    completed.catch(error => { failure = error })
    try {
      if (!via) {
        await assert.rejects(completed); await delay(100)
        assert(!delivered.has(token), 'Unavailable node delivered application data')
        assert.equal(directConnections, before.direct, 'Failed verification opened a DIRECT connection')
        assert.equal(directBytes, before.bytes, 'Failed verification leaked DIRECT application data')
        assert(!coreFailure)
        expectedFailures++; decisions.push({ host, outcome: 'failed-without-direct-connection', proxyMode })
        return
      }
      const rows = await eventually(() => { if (failure) throw failure; return delivered.get(token) }, 'application delivery')
      assert.equal(rows.length, 1); assert.equal(rows[0].via, via); assert.equal(rows[0].payload, payload)
      const row = await eventually(async () => ((await controller('/connections')).connections || []).find(item => item.metadata.host === host && Number(item.metadata.destinationPort) === port), 'connection route')
      assert.deepEqual(row.chains.toSorted(), [via === 'DIRECT' ? 'DIRECT' : nodeName, 'VERGE-ADAPTIVE'].toSorted())
      if (expectedDecision) assert.equal(row.destinationDecision, expectedDecision)
      rows[0].response.writeHead(200, { 'Content-Length': token.length, Connection: 'close' }).end(token)
      assert.equal(await completed, token)
      decisions.push({ host, via, decision: row.destinationDecision || 'fixed-rule' })
      await eventually(async () => !((await controller('/connections')).connections || []).some(item => item.id === row.id), 'connection cleanup')
    } finally { socket?.destroy() }
  }
  const hasRule = (value, host, port, policy) => (value.rules || []).some(rule => rule.host === host && rule.port === port && rule.path === policy)
  const expectRule = (host, port, policy) => eventually(async () => { const value = await state(); return hasRule(value, host, port, policy) && value }, 'local published decision')
  const fetchLocal = async (value, authenticated = false) => {
    const url = new URL(value, adminBase)
    assert.equal(url.protocol, 'http:'); assert.equal(url.hostname, local)
    assert.equal(url.port, String(authenticated ? managementPort : sitePort))
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: authenticated ? { Cookie: cookie } : {} })
    assert.equal(response.status, 200, 'Published artifact unavailable')
    const text = await response.text(); assert(text.length < 4 * 1024 * 1024)
    assertPrivate(text)
    return { text, etag: response.headers.get('etag'), url }
  }
  const download = async () => {
    const links = await admin('/api/links')
    const direct = await fetchLocal(links.direct)
    const proxy = await fetchLocal(links.proxy)
    const shadow = await fetchLocal(links.shadow)
    const example = await fetchLocal(links.example, true)
    const sync = await fetchLocal(links.sync)
    const shadowEntry = Buffer.from((await fetchLocal(links.syncShadow)).text, 'base64').toString()
    assert.match(shadowEntry, /^ss:\/\/[\w-]+@sync\.invalid:1#/)
    const name = decodeURIComponent(shadowEntry.split('#')[1])
    const receipt = await state()
    assert.match(receipt.syncUserId, /^[0-9A-F]{12}$/)
    const beijing = new Date(Date.parse(receipt.syncedAt) + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ')
    const label = '仅展示 · UID ' + receipt.syncUserId + ' · 同步成功 ' + beijing + ' UTC+8 · v' + receipt.versionText
    assert.equal(name, label + (receipt.onlyProtected ? ' · 仅保护规则' : ''))
    assert(sync.text.includes(name) && sync.text.includes('type: reject'))
    assert(!sync.text.includes('server:') && !sync.text.includes('port:'))
    assert(example.text.includes('cva-sync-status') && example.text.includes('同步状态（仅展示）'))
    assert(example.text.includes('enable: false') && example.text.includes('empty-fallback: REJECT'))
    assert.equal((shadow.text.match(/^\[General\]$/gm) || []).length, 1)
    assert.equal((shadow.text.match(/^\[Rule\]$/gm) || []).length, 1)
    assert.match(shadow.text, /^FINAL,PROXY\s*$/m)
    assert.match(shadow.text, /^update-url = http:\/\/127\.0\.0\.1:/m)
    assert.match(proxy.text, /DOMAIN-SUFFIX,chatgpt\.com/)
    assert.match(proxy.text, /DOMAIN-SUFFIX,openai\.com/)
    assert.match(example.text, /RULE-SET,.*no-resolve/)
    for (const item of [direct, proxy, shadow]) {
      assert(item.etag, 'Artifact ETag missing')
      const unchanged = await fetch(item.url, { redirect: 'error', headers: { 'If-None-Match': item.etag } })
      assert.equal(unchanged.status, 304)
    }
    return { links, direct: direct.text, proxy: proxy.text, shadow: shadow.text }
  }
  const assertRemote = (files, host, port, policy) => {
    const mihomo = `(DOMAIN,${host}),(DST-PORT,${port})`
    assert.equal(files.direct.includes(mihomo), policy === 'DIRECT')
    assert.equal(files.proxy.includes(mihomo), policy === 'PROXY')
    if (policy) assert(files.shadow.includes(`(DOMAIN,${host}),(DST-PORT,${port})),${policy}`))
    else assert(!files.shadow.includes(host))
  }
  const negativeAction = async (body, headers, status) => {
    const response = await fetch(adminBase + '/api/action', { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
    assert(status.includes(response.status), 'Publisher authorization boundary failed')
  }
  const version = await start()
  let current = await state()
  assert.equal(current.bound, '')
  assert(!current.syncedAt)
  const pending = await admin('/api/links')
  assert((await fetchLocal(pending.sync)).text.includes('UID ' + current.syncUserId + ' · 待首次同步'))
  const unauthenticated = await fetch(adminBase + '/api/state', { redirect: 'error' })
  assert([401, 403].includes(unauthenticated.status))
  await negativeAction({ action: 'bind', scope: current.scope }, { Cookie: cookie }, [400, 403])
  await negativeAction({ action: 'bind', scope: '0'.repeat(64) }, { Cookie: cookie, 'X-Bridge': '1' }, [400, 409])
  await exchange('unbound.publisher.smoke.test', originPort, 'DIRECT', 'race')
  assert.equal((await state()).rules.length, 0, 'Learning was collected without opt-in')
  await action('bind')
  assert.equal((await state()).bound, current.scope)
  await negativeAction({ action: 'rule', scope: current.scope, host: 'chatgpt.com', port: 443, path: 'DIRECT' },
    { Cookie: cookie, 'X-Bridge': '1' }, [400])
  checks.push('opt-in-and-session-scope-boundaries')
  const directHost = 'direct.publisher.smoke.test', selectedHost = 'selected.publisher.smoke.test'
  await exchange(directHost, originPort, 'DIRECT', 'race')
  await exchange(selectedHost, selectedPort, 'SELECTED', 'race')
  await expectRule(directHost, originPort, 'DIRECT')
  await expectRule(selectedHost, selectedPort, 'PROXY')
  await action('publish')
  let files = await download()
  assertRemote(files, directHost, originPort, 'DIRECT')
  assertRemote(files, selectedHost, selectedPort, 'PROXY')
  assert(!files.direct.includes('unbound.publisher.smoke.test'))
  checks.push('real-connections-to-rule-subscriptions')
  for (const policy of ['PROXY', 'DIRECT', 'REMOVE']) {
    await action('rule', { host: directHost, port: originPort, path: policy })
    const effective = policy === 'REMOVE' ? 'DIRECT' : policy
    await expectRule(directHost, originPort, effective)
    await exchange(directHost, originPort, effective === 'DIRECT' ? 'DIRECT' : 'SELECTED')
    await action('publish'); files = await download()
    assertRemote(files, directHost, originPort, effective)
  }
  checks.push('manual-overrides-local-and-remote')
  await action('withdraw', { host: directHost, port: originPort })
  await expectRule(directHost, originPort, 'PROXY')
  await exchange(directHost, originPort, 'SELECTED')
  await action('publish'); files = await download()
  assertRemote(files, directHost, originPort, 'PROXY')
  await action('restore', { host: directHost, port: originPort })
  await expectRule(directHost, originPort, 'DIRECT')
  await action('publish'); files = await download()
  assertRemote(files, directHost, originPort, 'DIRECT')
  checks.push('withdraw-and-restore')
  for (const mode of ['ack-close', 'offline']) {
    const host = `${mode}.publisher.smoke.test`
    await setProxy(mode)
    await exchange(host, originPort)
    assert(!(await state()).rules.some(rule => rule.host === host), 'Failed verification was published as a learned rule')
    await action('publish'); files = await download(); assertRemote(files, host, originPort)
    await exchange(directHost, originPort, 'DIRECT', 'cache')
    await setProxy('available')
    // A failed independent TLS check throttles subsequent checks for two seconds.
    // Retry only after that window; do not repeatedly visit the learned target.
    await delay(2100)
    await exchange(host, originPort, 'DIRECT', 'race')
    await expectRule(host, originPort, 'DIRECT')
  }
  await action('publish')
  const beforeRestart = await state(), beforeLinks = (await download()).links
  await start()
  current = await state()
  assert.equal(current.bound, current.scope); assert.equal(current.scope, beforeRestart.scope)
  assert(current.version >= beforeRestart.version)
  assert.equal(current.syncUserId, beforeRestart.syncUserId)
  assert.equal(current.syncedAt, beforeRestart.syncedAt)
  checks.push('display-only-status-and-receipt-restart')
  await expectRule(directHost, originPort, 'DIRECT')
  await expectRule(selectedHost, selectedPort, 'PROXY')
  await exchange(directHost, originPort, 'DIRECT', 'disk-cache')
  await exchange(selectedHost, selectedPort, 'SELECTED', 'disk-cache')
  files = await download()
  assert.deepEqual(files.links, beforeLinks)
  assertRemote(files, directHost, originPort, 'DIRECT')
  assertRemote(files, selectedHost, selectedPort, 'PROXY')
  checks.push('failed-probes-never-published-and-process-restart')
  if (timedPublishing) {
    const started = Date.now()
    const priorVersion = (await state()).version
    await action('settings', { uploadMinutes: 1, pullMinutes: 1, enabled: true })
    assert.equal((await state()).enabled, true)
    const host = 'timed.publisher.smoke.test'
    await exchange(host, originPort, 'DIRECT', 'race')
    await expectRule(host, originPort, 'DIRECT')
    const links = await admin('/api/links')
    assert(!(await fetchLocal(links.direct)).text.includes(host), 'A scheduled rule was published before its deadline')
    console.log('Waiting for the configured one-minute automatic publication; no manual publish action is sent.')
    await eventually(async () => (await fetchLocal(links.direct)).text.includes(`(DOMAIN,${host}),(DST-PORT,${originPort})`),
      'scheduled publication', 75000, 1000)
    timedPublishElapsedMs = Date.now() - started
    assert(timedPublishElapsedMs >= 55000, 'Automatic publication ignored its configured interval')
    assert((await state()).version > priorVersion)
    files = await download(); assertRemote(files, host, originPort, 'DIRECT')
    checks.push('real-one-minute-automatic-publication')
  }
  await action('revoke')
  current = await state()
  assert.equal(current.enabled, false)
  assert.equal(current.bound, current.scope)
  assert(hasRule(current, directHost, originPort, 'DIRECT'), 'Revocation unexpectedly deleted local learned choices')
  files = await download()
  assert.match(files.direct, /^payload: \[\]\s*$/)
  for (const host of hosts) {
    assert(!files.direct.includes(host) && !files.proxy.includes(host) && !files.shadow.includes(host), 'Revoked learned rule remains public')
  }
  const revoked = { direct: files.direct, proxy: files.proxy, shadow: files.shadow }
  await exchange('revoked.publisher.smoke.test', originPort, 'DIRECT', 'race')
  // Do not explicitly publish again: that would itself authorize a new upload.
  const revokedAt = Date.now()
  assert.equal(current.onlyProtected, true)
  const observationPeriod = timedPublishing ? 61000 : 1100
  if (timedPublishing) console.log('Observing one full publishing interval after revocation; local learning remains enabled.')
  while (Date.now() - revokedAt < observationPeriod) await delay(Math.min(5000, observationPeriod - (Date.now() - revokedAt)))
  revocationObservedMs = Date.now() - revokedAt
  assert.equal((await state()).syncedAt, current.syncedAt, 'Revoked publication sent a late confirmation')
  files = await download()
  assert.deepEqual({ direct: files.direct, proxy: files.proxy, shadow: files.shadow }, revoked)
  checks.push('revocation-keeps-local-state-and-removes-remote-exceptions')
  await controller('/cache/destination/sync', 'POST')
  const history = await fs.readFile(path.join(coreDirectory, 'cache.db'))
  for (const host of hosts) assert(!history.includes(Buffer.from(host)), 'Core cache contains plaintext destination history')
  for (const value of [secret, username, password, networkLabel]) assert(!history.includes(Buffer.from(value)), 'Core cache contains a plaintext credential')
  for (const rows of delivered.values()) assert.equal(rows.length, 1)
  assert.equal(delivered.size + expectedFailures, expected.size)
  assert.equal(decoyAttempts, 0); assert(authenticationChecks > 0); assert.deepEqual(fixtureErrors, [])
  independentTLS.verify()
  result = { passed: true, coreVersion: version, coreStarts: starts, applicationAttempts: expected.size,
    applicationDeliveries: delivered.size, expectedFailures, unselectedProxyAttempts: decoyAttempts,
    independentTLS: independentTLS.stats, timedPublishing, timedPublishElapsedMs, revocationObservedMs, checks, decisions }
} catch (error) {
  console.error(safeDiagnostic(error.stack || error.message))
  console.error('Publisher fixture diagnostics:\n' + JSON.stringify({ proxyMode, coreStarts: starts,
    applicationAttempts: expected.size, applicationDeliveries: delivered.size, expectedFailures,
    independentTLS: independentTLS?.stats, checks, decisions, fixtureErrors }, null, 2))
  if (coreLog) console.error('Core diagnostic output:\n' + safeDiagnostic(coreLog))
  process.exitCode = 1
} finally {
  await stopCore(); independentTLS?.close()
  for (const socket of sockets) socket.destroy()
  for (const server of [origin, proxy, decoy]) if (server.listening) await new Promise(resolve => server.close(resolve))
  if (dnsBound) await new Promise(resolve => dns.close(resolve))
  assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()))
  assert(path.basename(temporary).startsWith('cva-publisher-smoke-'))
  await fs.rm(temporary, { recursive: true, force: true })
}
if (result && !process.exitCode) console.log(JSON.stringify({ ...result, cleanupPassed: true }, null, 2))
