import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const argument = process.argv[2]
if (!argument || argument === '--help' || process.argv.length !== 3) {
  console.log('Usage: node scripts/adaptive-smoke-core.mjs <packaged-core>')
  console.log('Optional: CVA_CORE_RUNNER=qemu-arm (one executable, without arguments)')
  console.log('Optional: CVA_WINDOWS_TUN=1 (GitHub-hosted Windows x64 runners only)')
  console.log('Optional: CVA_AUTO_NETWORK=1 (native host, read-only local gateway identification)')
  console.log('Optional: CVA_AUTO_NETWORK_STRICT_FIRST=1 (require a disk-cache hit on the first request)')
  process.exit(argument === '--help' ? 0 : 2)
}

const windowsTun = process.env.CVA_WINDOWS_TUN === '1'
const autoNetwork = process.env.CVA_AUTO_NETWORK === '1'
const strictAutoFirst = process.env.CVA_AUTO_NETWORK_STRICT_FIRST === '1'
assert(!strictAutoFirst || autoNetwork, 'CVA_AUTO_NETWORK_STRICT_FIRST requires CVA_AUTO_NETWORK=1')
if (autoNetwork) {
  assert(!process.env.CVA_CORE_RUNNER && ['win32', 'linux', 'darwin'].includes(process.platform),
    'CVA_AUTO_NETWORK requires a native Windows, Linux or macOS core')
}
if (windowsTun) {
  assert(process.platform === 'win32' && process.arch === 'x64' &&
    process.env.GITHUB_ACTIONS === 'true' &&
    process.env.RUNNER_ENVIRONMENT === 'github-hosted' &&
    process.env.RUNNER_OS === 'Windows' && process.env.RUNNER_ARCH === 'X64' &&
    !process.env.CVA_CORE_RUNNER,
  'CVA_WINDOWS_TUN is restricted to native GitHub-hosted Windows x64 runners')
}
const core = path.resolve(argument)
assert((await fs.stat(core)).isFile(), 'Core executable must be a file')
const runner = process.env.CVA_CORE_RUNNER || ''
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'cva-core-smoke-'))
const sockets = new Set()
const losingSockets = new Set()
const servers = []
const deliveries = new Map()
const expected = new Map()
const fixtureErrors = []
const decisions = []
const dnsQueries = new Set()
const secret = randomBytes(24).toString('hex')
const directHost = 'direct-win.smoke.test'
const selectedHost = 'selected-win.smoke.test'
const directTunHost = 'direct-tun.smoke.test'
const selectedTunHost = 'selected-tun.smoke.test'
const autoWarmupHost = 'warmup-auto.smoke.test'
const autoTargetHost = 'target-auto.smoke.test'
const autoFirstHost = 'first-auto.smoke.test'
const directHosts = new Set([directHost, directTunHost])
const selectedHosts = new Set([selectedHost, selectedTunHost])
if (autoNetwork) {
  selectedHosts.add(autoWarmupHost)
  selectedHosts.add(autoTargetHost)
  selectedHosts.add(autoFirstHost)
}
let decoyAttempts = 0
let healthCheckConnections = 0
let loserApplicationBytes = 0
let child
let dnsServer
let coreFailure
let stopping = false
let coreLog = ''
let directRequestObserved = false
let result
let tunContext
let phase = 'fixture setup'
let activeExchange
let scenario = 'network-a-cold'
let coreStarts = 0
let autoRequests = 0
let autoVerification
const proxyConnects = { direct: 0, selected: 0, health: 0, unexpected: 0 }

async function windowsSnapshot() {
  assert(windowsTun, 'Windows network inspection requires the hosted-runner guard')
  const command = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$settings = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
[ordered]@{
  administrator = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  adapters = @(Get-NetAdapter -IncludeHidden | Select-Object Name,InterfaceGuid,ifIndex,Status)
  routes = @(Get-NetRoute -PolicyStore ActiveStore | Select-Object DestinationPrefix,NextHop,InterfaceIndex,RouteMetric)
  addresses = @(Get-NetIPAddress | Select-Object IPAddress,PrefixLength,InterfaceIndex)
  dns = @(Get-DnsClientServerAddress | Select-Object InterfaceIndex,AddressFamily,ServerAddresses)
  proxy = [ordered]@{ enable=$settings.ProxyEnable; server=$settings.ProxyServer; pac=$settings.AutoConfigURL }
} | ConvertTo-Json -Depth 6 -Compress
`
  const { stdout } = await promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command', command,
  ], { windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024 })
  return JSON.parse(stdout.replace(/^\uFEFF/, ''))
}

function ipv4Number(address) {
  const parts = address.split('.').map(Number)
  assert(parts.length === 4 && parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255))
  return parts.reduce((value, part) => value * 256 + part, 0)
}

function ipv4Range(prefix) {
  const [address, rawBits = '32'] = prefix.split('/')
  const bits = Number(rawBits)
  assert(Number.isInteger(bits) && bits >= 0 && bits <= 32)
  const size = 2 ** (32 - bits)
  const start = Math.floor(ipv4Number(address) / size) * size
  return [start, start + size - 1]
}

function rangesOverlap(left, right) {
  return left[0] <= right[1] && right[0] <= left[1]
}

function stableRows(rows) {
  return rows.map(row => JSON.stringify(row)).sort()
}

function assertExistingNetwork(before, current, testIndex) {
  for (const name of ['routes', 'addresses', 'dns']) {
    assert.deepEqual(stableRows(current[name].filter(row => row.InterfaceIndex !== testIndex)),
      stableRows(before[name]), `Existing Windows ${name} changed`)
  }
  assert.deepEqual(stableRows(current.adapters.filter(row => row.ifIndex !== testIndex)),
    stableRows(before.adapters), 'An existing Windows adapter changed')
  assert.deepEqual(current.proxy, before.proxy, 'Windows system proxy changed')
}

async function prepareWindowsTun() {
  const before = await windowsSnapshot()
  assert(before.administrator, 'The hosted TUN test requires an administrator token')
  const occupied = [
    ...before.routes.map(row => row.DestinationPrefix).filter(prefix => prefix.includes('.') && prefix !== '0.0.0.0/0'),
    ...before.addresses.filter(row => row.IPAddress.includes('.')).map(row => `${row.IPAddress}/${row.PrefixLength}`),
  ].map(ipv4Range)
  const start = randomBytes(2).readUInt16BE(0) % 512
  for (let offset = 0; offset < 512; offset++) {
    const value = (start + offset) % 512
    const base = `198.${18 + Math.floor(value / 256)}.${value % 256}`
    const prefix = `${base}.0/24`
    if (occupied.some(range => rangesOverlap(ipv4Range(prefix), range))) continue
    const device = `CVA-TUN-${randomBytes(4).toString('hex')}`
    assert(!before.adapters.some(adapter => adapter.Name === device))
    return { before, prefix, base, device, active: false, interfaceIndex: null, controllerPort: null }
  }
  throw new Error('No unused benchmark /24 is available for the isolated TUN test')
}

function startCore(configPath) {
  coreStarts++
  stopping = false
  coreFailure = undefined
  const args = ['-d', temporary, '-f', configPath]
  child = spawn(runner || core, runner ? [core, ...args] : args, {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => { coreLog = (coreLog + chunk.toString()).slice(-65536) })
  }
  child.once('error', error => { coreFailure = error })
  child.once('exit', (code, signal) => {
    if (!stopping) coreFailure = new Error(`Core exited before verification (${code ?? signal})`)
  })
}

async function stopCore() {
  stopping = true
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'close').catch(() => {})
    child.kill('SIGTERM')
    await Promise.race([closed, delay(2000)])
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await closed
    }
  }
}

async function assertWindowsTunReleased() {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const snapshot = await windowsSnapshot()
    const adapterPresent = snapshot.adapters.some(row => row.Name === tunContext.device)
    const routePresent = snapshot.routes.some(row => row.DestinationPrefix === tunContext.prefix ||
      row.InterfaceIndex === tunContext.interfaceIndex)
    if (!adapterPresent && !routePresent) {
      assertExistingNetwork(tunContext.before, snapshot, null)
      return
    }
    await delay(250)
  }
  throw new Error('The isolated Windows TUN adapter or routes remained after cleanup')
}

function acknowledgeLosingProxies() {
  for (const socket of losingSockets) {
    if (!socket.destroyed && !socket.writableEnded) {
      socket.end('HTTP/1.1 200 Connection Established\r\n\r\n')
    }
  }
}

function track(socket) {
  sockets.add(socket)
  socket.once('close', () => sockets.delete(socket))
  socket.on('error', () => {})
}

async function listen(server) {
  servers.push(server)
  server.on('connection', track)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

async function availablePort() {
  const server = net.createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

function application(via) {
  return http.createServer((request, response) => {
    const token = request.url?.replace(/^\//, '')
    const wanted = expected.get(token)
    if (!wanted || request.method !== 'POST') {
      fixtureErrors.push('Unexpected application request')
      response.writeHead(400).end()
      return
    }
    const chunks = []
    let length = 0
    request.on('data', chunk => {
      length += chunk.length
      if (length > 4096) request.destroy(new Error('Unexpected fixture payload size'))
      else chunks.push(chunk)
    })
    request.on('error', error => fixtureErrors.push(error.message))
    request.on('end', () => {
      const rows = deliveries.get(token) || []
      rows.push({ via, payload: Buffer.concat(chunks).toString(), response })
      deliveries.set(token, rows)
      if (via === 'DIRECT') {
        directRequestObserved = true
        acknowledgeLosingProxies()
      }
      // Hold the response until /connections has identified this live exchange.
    })
  })
}

function jsonRequest(port, endpoint, update, method = update ? 'PATCH' : 'GET') {
  return new Promise((resolve, reject) => {
    const body = update ? JSON.stringify(update) : undefined
    const request = http.request({
      hostname: '127.0.0.1', port, path: endpoint, agent: false,
      method,
      headers: {
        Authorization: `Bearer ${secret}`,
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
      },
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        try {
          assert.equal(response.statusCode, method === 'GET' ? 200 : 204, 'Controller request failed')
          resolve(method === 'GET' ? JSON.parse(Buffer.concat(chunks).toString()) : null)
        } catch (error) { reject(error) }
      })
    })
    request.on('error', reject)
    request.setTimeout(method === 'GET' ? 2000 : 15000, () => request.destroy(new Error('Controller request timed out')))
    request.end(body)
  })
}

async function fakeAddress(port, host, prefix) {
  const socket = dgram.createSocket('udp4')
  const header = Buffer.alloc(12)
  randomBytes(2).copy(header)
  header.writeUInt16BE(0x100, 2)
  header.writeUInt16BE(1, 4)
  const question = Buffer.concat([
    header,
    ...host.split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
    Buffer.from([0, 0, 1, 0, 1]),
  ])
  let timer
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Fake-IP DNS query timed out')), 5000)
      socket.once('error', reject)
      socket.once('message', packet => {
        try {
          assert(packet.length >= 12 && packet.readUInt16BE(0) === header.readUInt16BE(0))
          assert.equal(packet.readUInt16BE(2) & 15, 0, 'Fake-IP DNS returned an error')
          const skipName = start => {
            let offset = start
            while (offset < packet.length) {
              const size = packet[offset++]
              if (!size) return offset
              if ((size & 0xc0) === 0xc0) return offset + 1
              assert(size <= 63 && offset + size < packet.length)
              offset += size
            }
            throw new Error('Truncated DNS name')
          }
          let offset = 12
          for (let i = 0; i < packet.readUInt16BE(4); i++) offset = skipName(offset) + 4
          for (let i = 0; i < packet.readUInt16BE(6); i++) {
            offset = skipName(offset)
            const type = packet.readUInt16BE(offset)
            const length = packet.readUInt16BE(offset + 8)
            offset += 10
            assert(offset + length <= packet.length)
            if (type === 1 && length === 4) {
              const address = [...packet.subarray(offset, offset + 4)].join('.')
              assert(rangesOverlap(ipv4Range(prefix), ipv4Range(address)), 'DNS answer escaped the test subnet')
              resolve(address)
              return
            }
            offset += length
          }
          throw new Error('No fake IPv4 address in DNS response')
        } catch (error) { reject(error) }
      })
      socket.send(question, port, '127.0.0.1', error => { if (error) reject(error) })
    })
  } finally {
    clearTimeout(timer)
    socket.close()
  }
}

async function eventually(check, description, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (coreFailure) throw coreFailure
    const result = await check()
    if (result) return result
    await delay(50)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

async function waitForInbound(port) {
  // The controller starts before the inbound listeners. This gap is observable
  // under emulation, so a successful /version response is not sufficient.
  await eventually(() => new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    const finish = ready => { socket.destroy(); resolve(ready) }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(1000, () => finish(false))
  }), 'mixed proxy listener')
}

function fixtureNetworks(proxyPorts, destinations) {
  // The bounded disk cache deliberately evicts colliding 12-bit slots. Choose
  // fixture labels without collisions so this test checks network isolation,
  // not the independent capacity/eviction policy tested in cachefile.
  for (let attempt = 0; attempt < 100; attempt++) {
    const a = `smoke-network-a-${randomUUID()}`
    const b = `smoke-network-b-${randomUUID()}`
    const slots = []
    for (const [network, port] of [[a, proxyPorts[0]], [b, proxyPorts[0]], [a, proxyPorts[1]]]) {
      const fields = [network, 'VERGE-ADAPTIVE', 'SELECTED', 'Http', `127.0.0.1:${port}`, 'DIRECT', 'Direct', '']
      const scope = createHash('sha256').update(JSON.stringify(fields)).digest()
      for (const [host, destinationPort] of destinations) {
        const portBytes = Buffer.alloc(2)
        portBytes.writeUInt16BE(destinationPort)
        const digest = createHash('sha256').update(scope).update(portBytes).update(host).digest()
        slots.push(((digest[0] & 15) << 8) | digest[1])
      }
    }
    if (new Set(slots).size === slots.length) return { a, b }
  }
  throw new Error('Could not allocate non-colliding history fixtures')
}

async function assertHistoryPrivacy(networks) {
  const bytes = await fs.readFile(path.join(temporary, 'cache.db'))
  assert(bytes.length > 0, 'No disk cache was created')
  for (const value of [...directHosts, ...selectedHosts, ...Object.values(networks), secret]) {
    assert(!bytes.includes(Buffer.from(value)), 'Disk history contains plaintext fixture identity or credentials')
  }
  for (const { payload } of expected.values()) {
    assert(!bytes.includes(Buffer.from(payload)), 'Disk history contains an application payload')
  }
}

function businessRequest(port, host, destinationPort, token, payload, address) {
  const result = new Promise((resolve, reject) => {
    const request = http.request({
      hostname: address || '127.0.0.1', port: address ? destinationPort : port,
      path: address ? `/${token}` : `http://${host}:${destinationPort}/${token}`,
      method: 'POST', agent: false,
      headers: {
        Host: `${host}:${destinationPort}`, Connection: 'close',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        try {
          assert.equal(response.statusCode, 200)
          resolve(Buffer.concat(chunks).toString())
        } catch (error) { reject(error) }
      })
    })
    request.on('error', reject)
    request.setTimeout(15000, () => request.destroy(new Error('Business request timed out')))
    request.end(payload)
  })
  result.catch(() => {})
  return result
}

try {
  if (windowsTun) tunContext = await prepareWindowsTun()
  dnsServer = dgram.createSocket('udp4')
  dnsServer.on('error', error => fixtureErrors.push(error.message))
  dnsServer.on('message', (packet, remote) => {
    try {
      assert(packet.length >= 17 && packet.readUInt16BE(4) === 1, 'Unexpected DNS question')
      let offset = 12
      const labels = []
      while (packet[offset] !== 0) {
        const length = packet[offset++]
        assert(length > 0 && length <= 63 && offset + length < packet.length)
        labels.push(packet.subarray(offset, offset + length).toString('ascii'))
        offset += length
      }
      offset++
      const type = packet.readUInt16BE(offset)
      const questionEnd = offset + 4
      assert(questionEnd <= packet.length)
      const host = labels.join('.').toLowerCase()
      const allowed = directHosts.has(host) || selectedHosts.has(host)
      if (!allowed) fixtureErrors.push(`Unexpected DNS name ${host}`)
      dnsQueries.add(host)
      const answer = allowed && type === 1
      const header = Buffer.alloc(12)
      header.writeUInt16BE(packet.readUInt16BE(0), 0)
      header.writeUInt16BE(allowed ? 0x8180 : 0x8183, 2)
      header.writeUInt16BE(1, 4)
      header.writeUInt16BE(answer ? 1 : 0, 6)
      const bytes = Buffer.concat([
        header, packet.subarray(12, questionEnd),
        answer ? Buffer.from('c00c000100010000001e00047f000001', 'hex') : Buffer.alloc(0),
      ])
      dnsServer.send(bytes, remote.port, remote.address)
    } catch (error) { fixtureErrors.push(error.message) }
  })
  dnsServer.bind(0, '127.0.0.1')
  await once(dnsServer, 'listening')
  const localDns = `udp://127.0.0.1:${dnsServer.address().port}`
  const directApplication = application('DIRECT')
  const selectedApplication = application('SELECTED')
  const directPort = await listen(directApplication)
  const closedPort = await availablePort()
  const rejectProxyRequest = (_request, response) => {
    fixtureErrors.push('Expected HTTP CONNECT negotiation')
    response.writeHead(400).end()
  }
  const handleProxyConnect = (request, socket, head) => {
    const directDestination = [...directHosts].some(host => request.url === `${host}:${directPort}`)
    const selectedDestination = [...selectedHosts].some(host => request.url === `${host}:${closedPort}`)
    if (directDestination) {
      proxyConnects.direct++
      // A late CONNECT acknowledgement must never receive the winning payload.
      losingSockets.add(socket)
      socket.once('close', () => losingSockets.delete(socket))
      loserApplicationBytes += head.length
      socket.on('data', chunk => { loserApplicationBytes += chunk.length })
      if (directRequestObserved) acknowledgeLosingProxies()
    } else if (selectedDestination) {
      proxyConnects.selected++
      if (head.length) fixtureErrors.push('Payload arrived before CONNECT was acknowledged')
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      selectedApplication.emit('connection', socket)
      if (head.length) socket.unshift(head)
    } else if (request.url === `127.0.0.1:${closedPort}`) {
      // The fallback group's initial health check uses only this local URL.
      healthCheckConnections++
      proxyConnects.health++
      socket.destroy()
    } else {
      proxyConnects.unexpected++
      fixtureErrors.push(`Unexpected proxy destination ${request.url}`)
      socket.destroy()
    }
  }
  const proxy = http.createServer(rejectProxyRequest)
  proxy.on('connect', handleProxyConnect)
  const proxyPort = await listen(proxy)
  const replacementProxy = http.createServer(rejectProxyRequest)
  replacementProxy.on('connect', handleProxyConnect)
  const replacementProxyPort = await listen(replacementProxy)
  const decoy = net.createServer(socket => {
    decoyAttempts++
    socket.destroy()
  })
  const decoyPort = await listen(decoy)
  const inboundPort = await availablePort()
  const controllerPort = await availablePort()
  assert.equal(new Set([directPort, closedPort, proxyPort, replacementProxyPort, decoyPort, inboundPort, controllerPort]).size, 7,
    'OS reused a reserved port; rerun the smoke test')
  const networks = fixtureNetworks([proxyPort, replacementProxyPort], [[directHost, directPort], [selectedHost, closedPort]])
  const configPath = path.join(temporary, 'config.yaml')
  const configuration = {
    'mixed-port': inboundPort,
    'allow-lan': false,
    'bind-address': '127.0.0.1',
    'external-controller': `127.0.0.1:${controllerPort}`,
    secret, mode: 'rule', ipv6: false,
    'log-level': 'info', 'find-process-mode': 'off', 'geo-auto-update': false,
    dns: {
      enable: true, listen: '', ipv6: false, 'enhanced-mode': 'normal',
      'use-hosts': false, 'use-system-hosts': false,
      nameserver: [localDns], 'default-nameserver': [localDns],
      'direct-nameserver': [localDns], 'proxy-server-nameserver': [localDns],
      fallback: [],
    },
    tun: { enable: false },
    profile: { 'store-selected': false, 'store-fake-ip': false },
    proxies: [
      { name: 'SELECTED', type: 'http', server: '127.0.0.1', port: proxyPort },
      { name: 'UNSELECTED', type: 'http', server: '127.0.0.1', port: decoyPort },
    ],
    'proxy-groups': [{
      name: 'VERGE-ADAPTIVE', type: 'fallback', proxies: ['SELECTED', 'DIRECT'],
      'destination-aware': true, interval: 0, lazy: true,
      'destination-network': networks.a,
      url: `http://127.0.0.1:${closedPort}/health`,
    }],
    rules: ['MATCH,VERGE-ADAPTIVE'],
  }
  await fs.writeFile(configPath, JSON.stringify(configuration, null, 2))
  phase = 'core startup'
  startCore(configPath)
  const version = await eventually(async () => {
    try { return await jsonRequest(controllerPort, '/version') } catch { return null }
  }, 'core startup')
  assert(version.capabilities?.includes('destination-aware'), 'Packaged core lacks destination-aware capability')
  assert(version.capabilities?.includes('destination-persistence-v2'), 'Packaged core lacks destination-persistence-v2 capability')
  phase = 'mixed proxy startup'
  await waitForInbound(inboundPort)
  phase = 'loopback exchanges'
  async function checkExchange([host, destinationPort, via, decision], address) {
    const token = randomUUID()
    const payload = `application-payload-${token}`
    expected.set(token, { payload, via })
    activeExchange = { scenario, host, via, decision, inbound: address ? 'TUN' : 'HTTP', stage: 'application delivery' }
    const completed = businessRequest(inboundPort, host, destinationPort, token, payload, address)
    let requestFailure
    completed.catch(error => { requestFailure = error })
    const received = await eventually(() => {
      if (requestFailure) {
        throw new Error(`Business request failed for ${host}: ${requestFailure.message}`, { cause: requestFailure })
      }
      return deliveries.get(token)
    }, `application delivery for ${host}`, 15000)
    assert.equal(received.length, 1, 'Application request was delivered more than once')
    assert.equal(received[0].via, via, 'Application arrived via an unexpected path')
    assert.equal(received[0].payload, payload, 'Application payload changed')
    activeExchange.stage = 'connection decision'
    const connection = await eventually(async () => {
      const snapshot = await jsonRequest(controllerPort, '/connections')
      return (snapshot.connections || []).find(row => row.metadata.host === host &&
        Number(row.metadata.destinationPort) === destinationPort)
    }, 'connection decision')
    assert(connection.chains.includes('VERGE-ADAPTIVE'))
    assert(connection.chains.includes(via))
    assert(connection.chains.every(name => name === 'VERGE-ADAPTIVE' || name === via))
    const observedDecision = connection.destinationDecision
    if (Array.isArray(decision)) assert(decision.includes(observedDecision), 'Unexpected warmup decision')
    else assert.equal(observedDecision, decision)
    assert.equal(connection.rule.toLowerCase(), 'match')
    if (address) assert.equal(connection.metadata.type.toLowerCase(), 'tun', 'Business traffic bypassed TUN')
    decisions.push({ scenario, host, via, decision: observedDecision, chains: connection.chains, inbound: connection.metadata.type })
    activeExchange.stage = 'business response'
    received[0].response.writeHead(200, { Connection: 'close' }).end(`received-via-${via}`)
    assert.equal(await completed, `received-via-${via}`)
    activeExchange.stage = 'connection cleanup'
    await eventually(async () => {
      const snapshot = await jsonRequest(controllerPort, '/connections')
      return !(snapshot.connections || []).some(row => row.id === connection.id)
    }, 'connection cleanup')
    activeExchange = undefined
    return observedDecision
  }
  for (const test of [
    [directHost, directPort, 'DIRECT', 'race'],
    [selectedHost, closedPort, 'SELECTED', 'race'],
    [directHost, directPort, 'DIRECT', 'cache'],
    [selectedHost, closedPort, 'SELECTED', 'cache'],
  ]) await checkExchange(test)
  for (const [name, network, port, modes] of [
    ['same-network-restart', networks.a, proxyPort, ['disk-cache']],
    ['other-network-cold', networks.b, proxyPort, ['race', 'cache']],
    ['return-original-network', networks.a, proxyPort, ['disk-cache']],
    ['changed-endpoint-cold', networks.a, replacementProxyPort, ['race']],
    ['changed-endpoint-restart', networks.a, replacementProxyPort, ['disk-cache']],
  ]) {
    scenario = name
    phase = `${scenario}: restart`
    await eventually(() => losingSockets.size === 0, 'losing connection cleanup before restart')
    await jsonRequest(controllerPort, '/cache/destination/sync', undefined, 'POST')
    await stopCore()
    await assertHistoryPrivacy(networks)
    directRequestObserved = false
    configuration['proxy-groups'][0]['destination-network'] = network
    configuration.proxies[0].port = port
    await fs.writeFile(configPath, JSON.stringify(configuration, null, 2))
    startCore(configPath)
    await eventually(async () => {
      try { return await jsonRequest(controllerPort, '/version') } catch { return null }
    }, `core startup for ${scenario}`)
    await waitForInbound(inboundPort)
    phase = `${scenario}: exchanges`
    for (const decision of modes) {
      await checkExchange([directHost, directPort, 'DIRECT', decision])
      await checkExchange([selectedHost, closedPort, 'SELECTED', decision])
    }
  }
  if (autoNetwork) {
    const before = expected.size
    networks.auto = `smoke-auto-${randomUUID()}`
    configuration['proxy-groups'][0]['destination-network'] = networks.auto
    configuration['proxy-groups'][0]['destination-network-auto'] = true
    configuration.proxies[0].port = proxyPort
    const restartAuto = async () => {
      await jsonRequest(controllerPort, '/cache/destination/sync', undefined, 'POST')
      await stopCore()
      await assertHistoryPrivacy(networks)
      await fs.writeFile(configPath, JSON.stringify(configuration, null, 2))
      startCore(configPath)
      await eventually(async () => {
        try { return await jsonRequest(controllerPort, '/version') } catch { return null }
      }, 'automatic network core startup')
      await waitForInbound(inboundPort)
    }
    const warmup = async () => {
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        const decision = await checkExchange([autoWarmupHost, closedPort, 'SELECTED', ['race', 'cache', 'disk-cache']])
        if (decision === 'cache' || decision === 'disk-cache') return
        await delay(150)
      }
      throw new Error('Automatic network warmup did not reach cache; a stable local gateway identity is required')
    }
    scenario = 'auto-network-learning'
    phase = scenario
    await restartAuto()
    await warmup()
    await checkExchange([autoTargetHost, closedPort, 'SELECTED', 'race'])
    await checkExchange([autoTargetHost, closedPort, 'SELECTED', 'cache'])
    await checkExchange([autoFirstHost, closedPort, 'SELECTED', 'race'])
    await checkExchange([autoFirstHost, closedPort, 'SELECTED', 'cache'])
    await jsonRequest(controllerPort, '/cache/destination/sync', undefined, 'POST')
    scenario = 'auto-network-disk-preflight'
    phase = scenario
    // Reload discards destination memory while retaining the observed host
    // identity. All records must survive before testing a full restart.
    // A cache miss here fails explicitly; it is not assumed to be a collision.
    await jsonRequest(controllerPort, '/configs?force=true', { path: configPath }, 'PUT')
    await warmup()
    await checkExchange([autoTargetHost, closedPort, 'SELECTED', 'disk-cache'])
    await checkExchange([autoFirstHost, closedPort, 'SELECTED', 'disk-cache'])
    scenario = 'auto-network-process-restart'
    phase = scenario
    await restartAuto()
    const firstRequestDecision = await checkExchange([
      autoFirstHost, closedPort, 'SELECTED', strictAutoFirst ? 'disk-cache' : ['race', 'disk-cache'],
    ])
    // Keep the main target untouched while the separate warmup target waits
    // for identity readiness. Its first request must restore the disk choice.
    await warmup()
    await checkExchange([autoTargetHost, closedPort, 'SELECTED', 'disk-cache'])
    autoRequests = expected.size - before
    autoVerification = {
      requests: autoRequests, diskCoexistence: true, processRestart: true,
      firstRequestDecision, firstRequestRequired: strictAutoFirst,
    }
  }
  if (windowsTun) {
    scenario = 'isolated-tun'
    phase = 'isolated TUN startup'
    await jsonRequest(controllerPort, '/cache/destination/sync', undefined, 'POST')
    await stopCore()
    directRequestObserved = false
    const dnsPort = await availablePort()
    configuration.dns = {
      ...configuration.dns,
      listen: `127.0.0.1:${dnsPort}`, 'enhanced-mode': 'fake-ip',
      'fake-ip-range': `${tunContext.base}.1/24`, 'fake-ip-filter': [],
    }
    configuration['proxy-groups'][0]['destination-network-auto'] = false
    configuration.tun = {
      enable: true, device: tunContext.device, stack: 'gvisor', mtu: 1500,
      'auto-route': true, 'auto-detect-interface': false, 'auto-redirect': false,
      'dns-mode': 'disabled', 'dns-hijack': [], 'strict-route': false,
      'route-address': [tunContext.prefix], 'inet6-address': [],
    }
    await fs.writeFile(configPath, JSON.stringify(configuration, null, 2))
    tunContext.active = true
    tunContext.controllerPort = controllerPort
    startCore(configPath)
    await eventually(async () => {
      try { return await jsonRequest(controllerPort, '/version') } catch { return null }
    }, 'TUN core startup')
    const active = await eventually(async () => {
      const snapshot = await windowsSnapshot()
      const adapter = snapshot.adapters.find(row => row.Name === tunContext.device)
      if (!adapter) return null
      tunContext.interfaceIndex = adapter.ifIndex
      assertExistingNetwork(tunContext.before, snapshot, adapter.ifIndex)
      assert(!snapshot.routes.some(row => row.InterfaceIndex === adapter.ifIndex &&
        (row.DestinationPrefix === '0.0.0.0/0' || row.DestinationPrefix === '::/0')),
      'TUN created an unexpected default route')
      if (adapter.Status !== 'Up' || !snapshot.routes.some(row =>
        row.InterfaceIndex === adapter.ifIndex && row.DestinationPrefix === tunContext.prefix)) return null
      return snapshot
    }, 'isolated Wintun route')
    assertExistingNetwork(tunContext.before, active, tunContext.interfaceIndex)
    const ownedRoutes = active.routes.filter(row => row.InterfaceIndex === tunContext.interfaceIndex)
    assert(!ownedRoutes.some(row => row.DestinationPrefix === '0.0.0.0/0' || row.DestinationPrefix === '::/0'),
      'TUN created an unexpected default route')
    for (const route of ownedRoutes.filter(row => row.DestinationPrefix.includes('.'))) {
      assert(route.DestinationPrefix === '224.0.0.0/4' || route.DestinationPrefix === '255.255.255.255/32' ||
        (ipv4Range(route.DestinationPrefix)[0] >= ipv4Range(tunContext.prefix)[0] &&
          ipv4Range(route.DestinationPrefix)[1] <= ipv4Range(tunContext.prefix)[1]),
      'TUN installed a route outside the isolated subnet')
    }
    const runtime = await jsonRequest(controllerPort, '/configs')
    assert.equal(runtime.tun?.enable, true)
    assert.equal(runtime.tun?.['dns-mode'], 'disabled')
    assert.equal(runtime.tun?.['strict-route'] ?? false, false)
    assert.equal(runtime.ipv6, false)
    assert.equal(runtime.tun?.['inet6-address']?.length || 0, 0)
    assert.deepEqual(runtime.tun?.['route-address'], [tunContext.prefix])
    const fakeDirect = await fakeAddress(dnsPort, directTunHost, tunContext.prefix)
    const fakeSelected = await fakeAddress(dnsPort, selectedTunHost, tunContext.prefix)
    assert.notEqual(fakeDirect, fakeSelected)
    phase = 'isolated TUN exchanges'
    for (const test of [
      [directTunHost, directPort, 'DIRECT', 'race'],
      [selectedTunHost, closedPort, 'SELECTED', 'race'],
      [directTunHost, directPort, 'DIRECT', 'cache'],
      [selectedTunHost, closedPort, 'SELECTED', 'cache'],
    ]) await checkExchange(test, test[0] === directTunHost ? fakeDirect : fakeSelected)
    assert(dnsQueries.has(directTunHost) && dnsQueries.has(selectedTunHost))
  }
  phase = 'final fixture assertions'
  await jsonRequest(controllerPort, '/cache/destination/sync', undefined, 'POST')
  await eventually(() => losingSockets.size === 0, 'losing connection cleanup')
  const requestCount = (windowsTun ? 20 : 16) + autoRequests
  assert.equal(deliveries.size, requestCount)
  for (const rows of deliveries.values()) assert.equal(rows.length, 1)
  assert.equal(decoyAttempts, 0, 'An unselected proxy was attempted')
  assert.equal(loserApplicationBytes, 0, 'Application bytes reached the losing proxy')
  assert(dnsQueries.has(directHost) && dnsQueries.has(selectedHost), 'Local DNS was not exercised')
  assert.deepEqual(fixtureErrors, [])
  result = {
    passed: true, coreVersion: version.version, runner: runner || 'native',
    applicationRequests: requestCount, applicationDeliveries: requestCount,
    localHealthCheckConnections: healthCheckConnections,
    unselectedProxyAttempts: decoyAttempts, losingProxyApplicationBytes: loserApplicationBytes,
    history: {
      coreStarts, sameNetworkRestart: true, networkIsolation: true,
      returnToOriginalNetwork: true, changedEndpointRejected: true, changedEndpointRestart: true,
      noPlaintextIdentityOrPayload: true,
    },
    ...(autoVerification ? { automaticNetwork: autoVerification } : {}),
    decisions,
    ...(windowsTun ? { windowsTun: {
      subnet: tunContext.prefix, requests: 4, dnsMode: 'disabled',
      shutdown: 'disable-before-exit', existingNetworkSettingsUnchanged: true,
    } } : {}),
  }
} catch (error) {
  console.error(error.stack || error.message)
  // Only synthetic fixture metadata is printed: no configuration, controller
  // credentials, request tokens or application payloads are included.
  console.error('Fixture diagnostic output:\n' + JSON.stringify({
    phase, activeExchange, runner: runner ? path.basename(runner) : 'native',
    completedExchanges: decisions.length,
    applicationDeliveries: [...deliveries.values()].reduce((count, rows) => count + rows.length, 0),
    dnsQueries: [...dnsQueries], proxyConnects,
    unselectedProxyAttempts: decoyAttempts, losingProxyApplicationBytes: loserApplicationBytes,
    fixtureErrors,
  }, null, 2))
  if (coreLog) console.error('Core diagnostic output:\n' + coreLog)
  process.exitCode = 1
} finally {
  stopping = true
  if (tunContext?.active) {
    try {
      // Windows process termination cannot substitute for a graceful TUN close.
      await jsonRequest(tunContext.controllerPort, '/configs', { tun: { enable: false } })
      await assertWindowsTunReleased()
    } catch (error) {
      console.error('Windows TUN shutdown failed: ' + error.message)
      process.exitCode = 1
    }
  }
  await stopCore()
  if (tunContext?.active) {
    try {
      await assertWindowsTunReleased()
      if (result) result.windowsTun.cleanupPassed = true
    } catch (error) {
      console.error('Windows network verification after core exit failed: ' + error.message)
      process.exitCode = 1
    }
  }
  for (const socket of sockets) socket.destroy()
  for (const server of servers) {
    await new Promise(resolve => server.close(() => resolve()))
  }
  if (dnsServer) await new Promise(resolve => dnsServer.close(resolve))
  assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()))
  assert(path.basename(temporary).startsWith('cva-core-smoke-'))
  await fs.rm(temporary, { recursive: true, force: true })
}
if (result && !process.exitCode) console.log(JSON.stringify({ ...result, cleanupPassed: true }, null, 2))
