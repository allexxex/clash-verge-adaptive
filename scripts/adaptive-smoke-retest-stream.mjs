// Native, loopback-only integration check for live interval changes.
// Never contact a running desktop, read an existing config, or enable TUN.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { independentTLSFixture } from './adaptive-smoke-tls.mjs'

const core = path.resolve(process.argv[2])
assert((await fs.stat(core)).isFile())
const host = '127.0.0.1'
const target = 'stream.fixture.invalid'
const secret = randomUUID()
const sockets = new Set()
const payloadSockets = new Set()
const packets = []
const tls = await independentTLSFixture()
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cva-period-stream-'))
const node = http.createServer()
const dns = dgram.createSocket('udp4')
let child, stream, diagnostic = ''
let controller
async function listen(server) {
  server.listen(0, host)
  await once(server, 'listening')
  return server.address().port
}
async function port() {
  const server = net.createServer()
  const value = await listen(server)
  await new Promise(resolve => server.close(resolve))
  return value
}
async function api(url, body, expected = 200) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host, port: controller, path: url, agent: false,
      method: body ? 'PATCH' : 'GET', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(3000) }, response => {
      const parts = []
      response.on('data', data => parts.push(data))
      response.on('end', () => {
        try {
          assert.equal(response.statusCode, expected, url + ' ' + Buffer.concat(parts))
          resolve(expected === 200 ? JSON.parse(Buffer.concat(parts)) : undefined)
        } catch (err) { reject(err) }
      })
      response.on('error', reject)
    })
    request.on('error', reject)
    request.end(body && JSON.stringify(body))
  })
}
async function current() {
  const info = await api('/proxies/VERGE-ADAPTIVE')
  return info.destinationRetestMinutes
}
async function snapshot() {
  const rows = (await api('/connections')).connections.filter(row => row.metadata.host === target)
  assert.equal(rows.length, 1)
  assert(rows[0].chains.includes('SELECTED'))
  assert(rows[0].chains.includes('VERGE-ADAPTIVE'))
  assert.equal(rows[0].destinationDecision, 'race')
  return rows[0].id
}
async function echo(index) {
  const frame = Buffer.from(String(index).padStart(4, '0') + '|' + randomUUID() + '\n')
  const reply = once(stream, 'data', { signal: AbortSignal.timeout(2500) })
  stream.write(frame)
  const [received] = await reply
  assert.deepEqual(received, frame)
}
try {
  dns.on('message', (msg, from) => {
    let end = 12
    while (msg[end]) end += msg[end] + 1
    const answer = Buffer.from(msg.subarray(0, end + 5))
    answer.writeUInt16BE(0x8183, 2) // synthetic NXDOMAIN for the DIRECT leg
    answer.fill(0, 6, 12)
    dns.send(answer, from.port, from.address)
  })
  dns.bind(0, host)
  await once(dns, 'listening')
  node.on('connect', (request, socket, head) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
    if (request.url === 'www.gstatic.com:443') return tls.accept(socket, head)
    assert.equal(request.url, target + ':8443')
    assert.equal(head.length, 0)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.on('data', data => { packets.push(data.toString()); payloadSockets.add(socket); socket.write(data) })
    socket.on('end', () => socket.end())
  })
  const proxyPort = await listen(node)
  const mixed = await port()
  controller = await port()
  assert.notEqual(controller, mixed)
  const resolver = 'udp://127.0.0.1:' + dns.address().port
  const config = { 'mixed-port': mixed, 'external-controller': host + ':' + controller, secret,
    mode: 'rule', 'allow-lan': false, 'find-process-mode': 'off', tun: { enable: false },
    tls: { 'custom-certifactes': [tls.certificate] },
    dns: { enable: true, ipv6: false, 'use-hosts': false, 'use-system-hosts': false,
      nameserver: [resolver], 'default-nameserver': [resolver], 'direct-nameserver': [resolver], 'proxy-server-nameserver': [resolver] },
    proxies: [{ type: 'http', name: 'SELECTED', server: host, port: proxyPort }],
    'proxy-groups': [{ name: 'VERGE-ADAPTIVE', type: 'fallback', proxies: ['DIRECT', 'SELECTED'],
      'destination-aware': true, 'destination-network': 'local-stream' }],
    rules: ['MATCH,VERGE-ADAPTIVE'] }
  const file = path.join(directory, 'config.yaml')
  await fs.writeFile(file, JSON.stringify(config))
  child = spawn(core, ['-d', directory, '-f', file], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const log of [child.stdout, child.stderr]) log.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2000) })
  const deadline = Date.now() + 15000
  while (true) {
    assert(child.exitCode === null && Date.now() < deadline, 'core not ready: ' + diagnostic)
    const version = await api('/version').catch(() => null)
    if (version?.capabilities?.includes('destination-persistence-v4')) break
    await delay(50)
  }
  assert.equal(await current(), 0)
  const request = http.request({ host, port: mixed, agent: false, method: 'CONNECT', path: target + ':8443' })
  request.end()
  const [response, socket] = await once(request, 'connect', { signal: AbortSignal.timeout(5000) })
  stream = socket
  stream.on('error', () => {})
  assert.equal(response.statusCode, 200)
  const started = Date.now()
  await echo(0)
  const original = await snapshot()
  const periods = [1, 10, 525600, 0, 60, 1, 0]
  let count = 1
  for (const minutes of periods) {
    await delay(process.env.CVA_LONG_STREAM === '1' ? 10000 : 500)
    await api('/configs', { 'destination-retest-minutes': minutes }, 204)
    assert.equal(await current(), minutes)
    await echo(count++)
    assert.equal(await snapshot(), original)
  }
  for (const minutes of [-1, 525601, 1.5]) {
    await api('/configs', { 'destination-retest-minutes': minutes }, 400)
    assert.equal(await current(), 0)
    await echo(count++)
    assert.equal(await snapshot(), original)
  }
  assert.equal(payloadSockets.size, 1)
  assert.equal(packets.length, count)
  assert.equal(new Set(packets).size, count)
  tls.verify()
  console.log(JSON.stringify({ passed: true, periods, invalidRejected: 3, frames: count, distinctApplicationSockets: payloadSockets.size,
    sameCoreConnectionId: true, elapsedMs: Date.now() - started, independentTLS: tls.stats }, null, 2))
} finally {
  stream?.destroy()
  if (child?.pid && child.exitCode === null) {
    const close = once(child, 'close')
    child.kill()
    await close
  }
  tls.close()
  for (const socket of sockets) socket.destroy()
  if (node.listening) await new Promise(resolve => node.close(resolve))
  dns.close()
  assert.equal(path.dirname(directory), path.resolve(os.tmpdir()))
  assert(path.basename(directory).startsWith('cva-period-stream-'))
  await fs.rm(directory, { recursive: true, force: true })
}
