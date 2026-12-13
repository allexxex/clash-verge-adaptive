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
  console.log('Usage: node scripts/adaptive-smoke-learning.mjs <core>')
  console.log('Optional: CVA_TEST_RETEST=1 runs a real one-minute retest; CVA_CORE_RUNNER=qemu-arm')
  console.log('Optional: CVA_AUTO_NETWORK=1 reads native gateway identity; CVA_GO=<native go executable>')
  process.exit(process.argv[2] === '--help' ? 0 : 2)
}
const core = path.resolve(process.argv[2])
assert((await fs.stat(core)).isFile())
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'cva-learning-smoke-'))
const local = '127.0.0.1'
const secret = randomBytes(24).toString('hex')
const runner = process.env.CVA_CORE_RUNNER || ''
const retest = process.env.CVA_TEST_RETEST === '1'
const autoNetwork = process.env.CVA_AUTO_NETWORK === '1'
assert(!autoNetwork || !runner, 'Automatic network identity requires a native core')
const failureModes = ['offline', 'auth', 'unknown', 'late407', 'ack-close', 'tls-stall']
const hosts = new Set([...failureModes, 'selected', 'period', 'warmup'].map(name => `${name}.learning.smoke.test`))
const sockets = new Set()
const proxySockets = new Set()
const expected = new Map()
const delivered = new Map()
const errors = []
const observations = []
const dns = dgram.createSocket('udp4')
let dnsBound = false
let proxyMode = 'available'
let proxyDelay = 150
let child
let coreFailure
let stopping = false
let coreLog = ''
let starts = 0
let expectedFailures = 0
let losingBytes = 0
let thirdProxyAttempts = 0
let directConnections = 0
let directApplicationBytes = 0
let independentChecks = 0
let acknowledgedClosed = 0
let independentTLS
let scenario = 'fixture-setup'
let result

function track(socket, selected = false) {
  sockets.add(socket)
  if (selected) proxySockets.add(socket)
  socket.once('close', () => { sockets.delete(socket); proxySockets.delete(socket) })
  socket.on('error', () => {})
}
async function listen(server, port = 0) {
  server.listen(port, local)
  await once(server, 'listening')
  return server.address().port
}
async function unusedPort() {
  const server = net.createServer()
  const port = await listen(server)
  await new Promise(resolve => server.close(resolve))
  return port
}
async function waitFor(check, description, timeout = 10000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (coreFailure) throw coreFailure
    const value = await check()
    if (value) return value
    await delay(30)
  }
  throw new Error(`Timed out waiting for ${description}`)
}
function application(via) {
  return http.createServer((request, response) => {
    const token = request.url?.slice(1)
    const wanted = expected.get(token)
    if (!wanted || request.method !== 'POST') { errors.push('Unexpected application request'); response.writeHead(400).end(); return }
    const bytes = []
    request.on('data', chunk => bytes.push(chunk))
    request.on('error', error => errors.push(error.message))
    request.on('end', () => {
      const rows = delivered.get(token) || []
      rows.push({ via, payload: Buffer.concat(bytes).toString(), response })
      delivered.set(token, rows)
    })
  })
}
const origin = application('DIRECT')
const selectedApplication = application('SELECTED')
origin.on('connection', socket => {
  directConnections++
  socket.on('data', bytes => { directApplicationBytes += bytes.length })
  track(socket)
})
const proxy = http.createServer((_request, response) => { errors.push('Expected CONNECT'); response.writeHead(400).end() })
proxy.on('connection', socket => track(socket, true))
const decoy = net.createServer(socket => { thirdProxyAttempts++; socket.destroy() })

function requestAPI(port, endpoint, method = 'GET') {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: local, port, path: endpoint, method, agent: false,
      headers: { Authorization: `Bearer ${secret}` } }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        try {
          assert.equal(response.statusCode, method === 'POST' ? 204 : 200)
          resolve(response.statusCode === 204 ? null : JSON.parse(Buffer.concat(chunks).toString()))
        } catch (error) { reject(error) }
      })
    })
    request.on('error', reject)
    request.setTimeout(5000, () => request.destroy(new Error('Controller timeout')))
    request.end()
  })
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
async function setOrigin(enabled, port) {
  if (!enabled && origin.listening) {
    origin.closeAllConnections()
    await new Promise(resolve => origin.close(resolve))
  } else if (enabled && !origin.listening) await listen(origin, port)
}
async function setProxy(mode, port, latency = 150) {
  proxyMode = mode
  proxyDelay = latency
  for (const socket of proxySockets) socket.destroy()
  if (mode === 'offline' && proxy.listening) await new Promise(resolve => proxy.close(resolve))
  else if (mode !== 'offline' && !proxy.listening) await listen(proxy, port)
}

try {
  independentTLS = await independentTLSFixture()
  dns.on('error', error => errors.push(error.message))
  dns.on('message', (query, from) => {
    try {
      assert(query.length >= 17 && query.readUInt16BE(4) === 1)
      let offset = 12
      const labels = []
      while (query[offset]) {
        const size = query[offset++]
        assert(size <= 63 && offset + size < query.length)
        labels.push(query.subarray(offset, offset + size).toString('ascii'))
        offset += size
      }
      offset++
      assert(hosts.has(labels.join('.')), 'DNS query escaped the synthetic fixture')
      const answer = query.readUInt16BE(offset) === 1
      const header = Buffer.alloc(12)
      header.writeUInt16BE(query.readUInt16BE(0)); header.writeUInt16BE(0x8180, 2)
      header.writeUInt16BE(1, 4); header.writeUInt16BE(answer ? 1 : 0, 6)
      dns.send(Buffer.concat([header, query.subarray(12, offset + 4),
        answer ? Buffer.from('c00c000100010000001e00047f000001', 'hex') : Buffer.alloc(0)]), from.port, from.address)
    } catch (error) { errors.push(error.message) }
  })
  dns.bind(0, local)
  await once(dns, 'listening')
  dnsBound = true
  const originPort = await listen(origin)
  const proxyPort = await listen(proxy)
  const decoyPort = await listen(decoy)
  const mixedPort = await unusedPort()
  const controllerPort = await unusedPort()
  const healthPort = await unusedPort()
  assert.equal(new Set([originPort, proxyPort, decoyPort, mixedPort, controllerPort, healthPort]).size, 6)
  proxy.on('connect', (request, socket, head) => {
    if (request.url === `${local}:${healthPort}`) return socket.destroy()
    const host = request.url?.slice(0, request.url.lastIndexOf(':'))
    const independent = request.url === 'www.gstatic.com:443'
    if (independent) independentChecks++
    if ((!independent && (!hosts.has(host) || request.url !== `${host}:${originPort}`)) || head.length) {
      errors.push('Unexpected CONNECT destination or premature payload'); socket.destroy(); return
    }
    if (proxyMode === 'late407') {
      const timer = setTimeout(() => {
        if (!socket.destroyed) socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      }, 120)
      socket.once('close', () => clearTimeout(timer))
      return
    }
    if (proxyMode === 'ack-close') {
      acknowledgedClosed++
      socket.end('HTTP/1.1 200 Connection Established\r\n\r\n')
      return
    }
    if (proxyMode === 'auth') return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    if (proxyMode === 'unknown') {
      socket.on('data', chunk => { losingBytes += chunk.length })
      return
    }
    if (independent) {
      if (proxyMode === 'tls-stall') {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        // TLS records are intentionally ignored. No TLS handshake is completed.
        socket.on('data', () => {})
        return
      }
      return independentTLS.accept(socket, head)
    }
    const timer = setTimeout(() => {
      if (socket.destroyed) return
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      selectedApplication.emit('connection', socket)
    }, proxyDelay)
    socket.once('close', () => clearTimeout(timer))
  })
  const resolver = `udp://${local}:${dns.address().port}`
  const configuration = {
    mode: 'rule', 'mixed-port': mixedPort, 'external-controller': `${local}:${controllerPort}`,
    secret, ipv6: false, 'allow-lan': false, 'bind-address': local, 'find-process-mode': 'off',
    tls: { 'custom-certifactes': [independentTLS.certificate] },
    tun: { enable: false }, profile: { 'store-selected': false, 'store-fake-ip': false },
    dns: { enable: true, ipv6: false, 'use-hosts': false, 'use-system-hosts': false,
      nameserver: [resolver], 'default-nameserver': [resolver], 'direct-nameserver': [resolver],
      'proxy-server-nameserver': [resolver], fallback: [] },
    proxies: [{ name: 'SELECTED', type: 'http', server: local, port: proxyPort },
      { name: 'UNSELECTED', type: 'http', server: local, port: decoyPort }],
    'proxy-groups': [{ name: 'VERGE-ADAPTIVE', type: 'fallback', proxies: ['DIRECT', 'SELECTED'],
      'destination-aware': true, 'destination-network': `learning-${randomUUID()}`,
      'destination-network-auto': autoNetwork,
      url: `http://${local}:${healthPort}/health`, interval: 0, lazy: true }],
    rules: ['MATCH,VERGE-ADAPTIVE'],
  }
  const config = path.join(temporary, 'config.yaml')
  const restart = async () => {
    if (child && !coreFailure) await requestAPI(controllerPort, '/cache/destination/sync', 'POST')
    await stopCore()
    await fs.writeFile(config, JSON.stringify(configuration))
    stopping = false; coreFailure = undefined; starts++
    const args = ['-d', temporary, '-f', config]
    child = spawn(runner || core, runner ? [core, ...args] : args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { coreLog = (coreLog + chunk).slice(-65536) })
    child.once('error', error => { coreFailure = error })
    child.once('exit', (code, signal) => { if (!stopping) coreFailure = new Error(`Core exited: ${code ?? signal}`) })
    const version = await waitFor(async () => {
      try { return await requestAPI(controllerPort, '/version') } catch { return null }
    }, 'core controller', 30000)
    assert(version.capabilities?.includes('destination-persistence-v4'), 'A verified permanent-learning v4 core is required')
    await waitFor(() => new Promise(resolve => {
      const socket = net.connect(mixedPort, local)
      socket.once('connect', () => { socket.destroy(); resolve(true) })
      socket.once('error', () => resolve(false))
    }), 'mixed listener')
    if (autoNetwork) {
      const previousMode = proxyMode
      const previousDelay = proxyDelay
      await setProxy('available', proxyPort)
      const deadline = Date.now() + 15000
      for (;;) {
        const decision = await exchange('warmup.learning.smoke.test', 'DIRECT', ['race', 'cache', 'disk-cache'])
        if (decision !== 'race') break
        assert(Date.now() < deadline, 'No stable automatic network identity observed')
        await delay(200)
      }
      await setProxy(previousMode, proxyPort, previousDelay)
    }
  }
  const exchange = async (host, via, decision) => {
    const before = { direct: directConnections, bytes: directApplicationBytes, checks: independentChecks,
      handshakes: independentTLS.stats.handshakes, closed: acknowledgedClosed }
    const token = randomUUID()
    const payload = `application-${token}`
    expected.set(token, { host, payload, via })
    let stream
    let failure
    const completed = (async () => {
      const request = http.request({ hostname: local, port: mixedPort, method: 'CONNECT',
        path: `${host}:${originPort}`, agent: false, signal: AbortSignal.timeout(6500) })
      const connected = once(request, 'connect')
      request.end()
      const [response, socket] = await connected
      stream = socket
      if (response.statusCode !== 200) throw new Error(`CONNECT returned ${response.statusCode}`)
      const body = new Promise((resolve, reject) => {
        let received = Buffer.alloc(0)
        socket.on('data', chunk => { received = Buffer.concat([received, chunk]); if (received.length > 8192) socket.destroy(new Error('Unexpected response size')) })
        socket.once('error', reject)
        socket.once('close', () => reject(new Error('Tunnel closed before its response completed')))
        socket.once('end', () => {
          const text = received.toString()
          const separator = text.indexOf('\r\n\r\n')
          if (separator < 0) reject(new Error('Tunnel closed without an application response'))
          else resolve(text.slice(separator + 4))
        })
        socket.setTimeout(6000, () => socket.destroy(new Error('Application response timeout')))
      })
      socket.write(`POST /${token} HTTP/1.1\r\nHost: ${host}:${originPort}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`)
      return body
    })()
    completed.catch(error => { failure = error })
    try {
      if (!via) {
        await assert.rejects(completed)
        await delay(100)
        assert(!delivered.has(token), 'An unavailable proxy unexpectedly delivered business data')
        assert.equal(directConnections, before.direct, 'An unverified comparison opened a DIRECT TCP connection')
        assert.equal(directApplicationBytes, before.bytes, 'Unverified DIRECT received application bytes')
        assert(!coreFailure, 'A crashed core is not an expected proxy failure')
        await requestAPI(controllerPort, '/version')
        expectedFailures++
        observations.push({ scenario, host, outcome: 'failed-without-delivery', proxyMode,
          directConnections: directConnections - before.direct, directApplicationBytes: directApplicationBytes - before.bytes,
          independentChecks: independentChecks - before.checks, acknowledgedClosed: acknowledgedClosed - before.closed })
        return
      }
      const rows = await waitFor(() => { if (failure) throw failure; return delivered.get(token) }, 'single application delivery')
      assert.equal(rows.length, 1); assert.equal(rows[0].via, via); assert.equal(rows[0].payload, payload)
      const connection = await waitFor(async () => ((await requestAPI(controllerPort, '/connections')).connections || []).find(row => row.metadata.host === host), 'decision')
      if (Array.isArray(decision)) assert(decision.includes(connection.destinationDecision))
      else assert.equal(connection.destinationDecision, decision)
      assert.deepEqual(connection.chains.toSorted(), [via, 'VERGE-ADAPTIVE'].toSorted())
      assert.match(connection.metadata.type.toLowerCase(), /http/)
      if (decision === 'fallback' || (via === 'SELECTED' && ['cache', 'disk-cache'].includes(decision))) {
        assert.equal(directConnections, before.direct, 'Proxy-only delivery opened a DIRECT TCP connection')
        assert.equal(directApplicationBytes, before.bytes)
      }
      if (via === 'DIRECT' && ['cache', 'disk-cache'].includes(decision)) {
        assert.equal(independentChecks, before.checks, 'A non-expired DIRECT preference unnecessarily probed the offline node')
      }
      if (decision === 'race' || decision === 'correction') {
        assert(independentChecks > before.checks && independentTLS.stats.handshakes > before.handshakes,
          'A comparison proceeded without a trusted independent TLS handshake')
      }
      rows[0].response.writeHead(200, { 'Content-Length': token.length, Connection: 'close' }).end(token)
      assert.equal(await completed, token)
      observations.push({ scenario, host, via, decision: connection.destinationDecision, proxyMode,
        directConnections: directConnections - before.direct,
        independentChecks: independentChecks - before.checks, trustedHandshakes: independentTLS.stats.handshakes - before.handshakes })
      await waitFor(async () => !((await requestAPI(controllerPort, '/connections')).connections || []).some(row => row.id === connection.id), 'connection cleanup')
      return connection.destinationDecision
    } finally { stream?.destroy() }
  }
  await restart()
  for (const mode of failureModes) {
    const host = `${mode}.learning.smoke.test`
    scenario = 'default-new-domain-' + mode
    await setProxy(mode, proxyPort)
    await exchange(host, ...(mode === 'tls-stall' ? ['SELECTED', 'fallback'] : []))
    await requestAPI(controllerPort, '/cache/destination/sync', 'POST')
    await stopCore()
    await setProxy('available', proxyPort)
    // Restart proves a failed comparison did not poison the persistent choice.
    child = undefined
    await restart()
    scenario = 'new-domain-restart-recovered-' + mode
    await exchange(host, 'DIRECT', 'race')
    if (mode === 'offline') {
      await setProxy('offline', proxyPort)
      scenario = 'learned-direct-remains-usable'
      await exchange(host, 'DIRECT', 'cache')
      await restart()
      await exchange(host, 'DIRECT', 'disk-cache')
      await setProxy('available', proxyPort, 0)
      await exchange(host, 'DIRECT', 'cache')
    }
  }
  const selectedHost = 'selected.learning.smoke.test'
  scenario = 'learn-selected'
  await setOrigin(false, originPort)
  await setProxy('available', proxyPort, 0)
  await exchange(selectedHost, 'SELECTED', 'race')
  await setOrigin(true, originPort)
  for (const mode of failureModes.filter(mode => mode !== 'tls-stall')) {
    scenario = 'default-learned-selected-' + mode
    await setProxy(mode, proxyPort)
    await exchange(selectedHost)
    await restart()
    await setProxy('available', proxyPort)
    scenario = 'learned-selected-restart-recovered-' + mode
    await exchange(selectedHost, 'SELECTED', 'disk-cache')
  }
  await setProxy('available', proxyPort)
  await exchange(selectedHost, 'SELECTED', 'cache')
  await restart()
  await exchange(selectedHost, 'SELECTED', 'disk-cache')
  if (retest) {
    configuration['proxy-groups'][0]['destination-retest-minutes'] = 1
    await restart()
    const host = 'period.learning.smoke.test'
    scenario = 'learn-before-one-minute-boundary'
    await setOrigin(false, originPort)
    await setProxy('available', proxyPort, 0)
    await exchange(host, 'SELECTED', 'race')
    const due = Date.now() + 61000
    await setOrigin(true, originPort)
    console.log('Waiting for the configured one-minute retest interval.')
    while (Date.now() < due) await delay(Math.min(5000, due - Date.now()))
    for (const mode of failureModes) {
      scenario = 'one-minute-due-' + mode
      await setProxy(mode, proxyPort)
      await exchange(host, ...(mode === 'tls-stall' ? ['SELECTED', 'fallback'] : []))
    }
    // Stop automatic retests, then restart: failed checks must preserve the
    // original proxy preference even when the old timestamp is already due.
    configuration['proxy-groups'][0]['destination-retest-minutes'] = 0
    await restart()
    await setProxy('available', proxyPort)
    scenario = 'failed-due-checks-restart-preserves-selected'
    await exchange(host, 'SELECTED', 'disk-cache')
    configuration['proxy-groups'][0]['destination-retest-minutes'] = 1
    await restart()
    await setProxy('available', proxyPort)
    scenario = 'node-recovered-correction'
    await exchange(host, 'DIRECT', 'correction')
    await setProxy('offline', proxyPort)
    await restart()
    await exchange(host, 'DIRECT', 'disk-cache')
  }
  await requestAPI(controllerPort, '/cache/destination/sync', 'POST')
  const history = await fs.readFile(path.join(temporary, 'cache.db'))
  for (const value of [...hosts, secret, configuration['proxy-groups'][0]['destination-network'],
    ...[...expected.values()].map(item => item.payload)]) {
    assert(!history.includes(Buffer.from(value)), 'Persistent history contains plaintext fixture identity or payload')
  }
  for (const rows of delivered.values()) assert.equal(rows.length, 1)
  assert.equal(delivered.size + expectedFailures, expected.size)
  assert.equal(thirdProxyAttempts, 0); assert.equal(losingBytes, 0); assert.deepEqual(errors, [])
  independentTLS.verify()
  result = { passed: true, coreStarts: starts, attempts: expected.size, applicationDeliveries: delivered.size,
    expectedFailures, thirdProxyAttempts, losingApplicationBytes: losingBytes, retestMinutes: retest ? 1 : 'omitted (default)',
    automaticNetwork: autoNetwork, independentTLS: independentTLS.stats, observations }
} catch (error) {
  console.error(error.stack || error.message)
  console.error('Learning fixture diagnostics:\n' + JSON.stringify({ proxyMode, attempts: expected.size,
    applicationDeliveries: delivered.size, expectedFailures, independentTLS: independentTLS?.stats, observations, errors }, null, 2))
  if (coreLog) console.error('Core diagnostic output:\n' + coreLog)
  process.exitCode = 1
} finally {
  await stopCore()
  independentTLS?.close()
  for (const socket of sockets) socket.destroy()
  for (const server of [origin, proxy, decoy]) if (server.listening) await new Promise(resolve => server.close(resolve))
  if (dnsBound) await new Promise(resolve => dns.close(resolve))
  assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()))
  assert(path.basename(temporary).startsWith('cva-learning-smoke-'))
  await fs.rm(temporary, { recursive: true, force: true })
}
if (result && !process.exitCode) console.log(JSON.stringify({ ...result, cleanupPassed: true }, null, 2))
