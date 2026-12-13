// Runs only inside the disposable portable-package acceptance environment.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { independentTLSFixture } from './adaptive-smoke-tls.mjs'

const local = '127.0.0.1'
const host = 'desktop-restart.smoke.test'
const warmup = 'desktop-warmup.smoke.test'

// TCP preserves byte order but can split a UUID across multiple data events.
async function receiveToken(socket) {
  const signal = AbortSignal.timeout(10000)
  let token = ''
  while (token.length < 36) {
    const bytes = socket.read()
    if (!bytes) {
      if (socket.readableEnded || socket.destroyed) throw new Error('Incomplete echo token')
      await once(socket, 'readable', { signal })
      continue
    }
    token += bytes.toString('ascii')
  }
  assert.equal(token.length, 36)
  return token
}

export async function smokeDesktopRestart({ data, launch, proxyPort }) {
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted')
  assert.equal(process.env.ADAPTIVE_INSTALL_SMOKE, '1')
  assert.equal(path.basename(data), 'data')
  await fs.access(path.join(data, '..', 'portable.flag'))
  const secret = randomUUID()
  const listener = net.createServer()
  const dns = dgram.createSocket('udp4')
  const proxy = http.createServer()
  const sockets = new Set()
  const deliveries = []
  const independentTLS = await independentTLSFixture()
  let queries = 0
  let fixtureConnects = 0
  // A local resolver keeps direct-path lookups inside this fixture.
  dns.on('message', (query, from) => {
    if (query.length < 12) return
    queries++
    const answer = Buffer.from(query)
    answer.writeUInt16BE(0x8183, 2)
    dns.send(answer, from.port, from.address)
  })
  proxy.on('connect', (request, socket, head) => {
    if (request.url === 'www.gstatic.com:443') return independentTLS.accept(socket, head)
    if (![host + ':8080', warmup + ':8080'].includes(request.url) || head.length) return socket.destroy()
    fixtureConnects++
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    receiveToken(socket).then(token => {
      deliveries.push(token)
      socket.write(token)
    }).catch(() => socket.destroy())
  })
  try {
    listener.listen(0, local)
    await once(listener, 'listening')
    const controller = local + ':' + listener.address().port
    dns.bind(0, local)
    await once(dns, 'listening')
    proxy.listen(0, local)
    await once(proxy, 'listening')
    const save = (file, value) => fs.writeFile(path.join(data, file), JSON.stringify(value))
    await fs.mkdir(path.join(data, 'profiles'), { recursive: true })
    await save('profiles/lab.yaml', {
      tls: { 'custom-certifactes': [independentTLS.certificate] },
      proxies: [{ name: 'Fixture', type: 'http', server: local, port: proxy.address().port }],
      rules: ['MATCH,REJECT'],
    })
    await save('profiles.yaml', {
      current: 'lab', items: [{ uid: 'lab', type: 'local', name: 'Lab', file: 'lab.yaml' }],
    })
    await save('verge.yaml', {
      enable_external_controller: true, enable_system_proxy: false, enable_tun_mode: false,
      enable_dns_settings: true, enable_auto_launch: false, enable_proxy_guard: false,
      enable_global_hotkey: false, auto_check_update: false,
    })
    const resolver = 'udp://' + local + ':' + dns.address().port
    await save('dns_config.yaml', {
      dns: { enable: true, ipv6: false, 'default-nameserver': [resolver], nameserver: [resolver] },
    })
    await save('config.yaml', {
      mode: 'adaptive', 'mixed-port': proxyPort, 'external-controller': controller, secret,
      ipv6: false, 'allow-lan': false, tun: { enable: false },
      'verge-adaptive': { profile: 'lab', node: 'Fixture', probe: false, pin: false, persist: true, network: 'lab' },
    })
    listener.close()
    await once(listener, 'close')
    const api = async (route, method = 'GET') => {
      const result = await fetch('http://' + controller + route, {
        method, headers: { Authorization: 'Bearer ' + secret }, signal: AbortSignal.timeout(5000),
      })
      assert(result.ok, 'Test controller ' + route + ' returned ' + result.status)
      return result.status === 204 ? null : result.json()
    }
    const exchange = async destination => {
      const connection = http.request({
        method: 'CONNECT', hostname: local, port: proxyPort, path: destination + ':8080',
        headers: { host: destination + ':8080' }, agent: false, signal: AbortSignal.timeout(10000),
      })
      const connected = once(connection, 'connect')
      connection.end()
      const [response, socket] = await connected
      try {
        assert.equal(response.statusCode, 200)
        const token = randomUUID()
        const echoed = receiveToken(socket)
        socket.write(token.slice(0, 8))
        await delay(15)
        socket.write(token.slice(8))
        assert.equal(await echoed, token)
        assert.deepEqual(deliveries.splice(0), [token])
        const rows = (await api('/connections')).connections.filter(row =>
          row.metadata.host === destination && Number(row.metadata.sourcePort) === socket.localPort)
        assert.equal(rows.length, 1)
        assert.deepEqual(rows[0].chains.toSorted(), ['Fixture', 'VERGE-ADAPTIVE'])
        return rows[0].destinationDecision
      } finally { socket.destroy() }
    }
    let scope
    const exercise = expected => async runtime => {
      const version = await api('/version')
      assert(version.capabilities?.includes('destination-persistence-v4'), 'Verified permanent learning requires the v4 core')
      const current = runtime.match(/destination-network:\s*['"]?(verge-v1-[a-f0-9]{64})/)?.[1]
      assert(current && /destination-network-auto:\s*true/.test(runtime), 'Saved adaptive settings were not applied')
      assert(runtime.includes(resolver), 'Local test resolver is missing')
      if (scope) assert.equal(current, scope, 'Scope changed after desktop restart')
      scope = current
      // A slow gateway observation deliberately returns the selected node with
      // no cache write. Retry only the separate readiness host. Each exchange
      // verifies the exact selected chain and one unique echoed payload.
      const deadline = Date.now() + 15000
      let learned = false
      let attempt = 0
      for (;;) {
        const started = Date.now()
        const beforeQueries = queries
        const decision = await exchange(warmup)
        if (attempt++ < 3 || decision !== 'fallback' || Date.now() >= deadline) {
          console.log('Portable readiness', JSON.stringify({
            attempt, decision, elapsedMs: Date.now() - started, queries, fixtureConnects,
            trustedFixtureConfigured: runtime.includes('custom-certifactes'),
            tls: independentTLS.stats,
          }))
        }
        if (decision === 'cache' || decision === 'disk-cache') break
        if (decision === 'race') {
          learned = true
        } else {
          assert.equal(decision, 'fallback')
          assert(!learned, 'Lost a learned preference while waiting for readiness')
          assert.equal(queries, beforeQueries, 'Cold fallback attempted direct DNS')
        }
        assert(Date.now() < deadline, 'No stable network identity observed')
        await delay(250)
      }
      if (expected === 'race') assert(learned, 'Warmup never learned a fresh preference')
      // Require a single decision on the real test host even on a cold start.
      assert.equal(await exchange(host), expected)
      await api('/cache/destination/sync', 'POST')
      console.log('Portable desktop persisted selection and reported', expected)
    }
    await launch(exercise('race'))
    assert(queries > 0, 'Direct path did not consult the local test resolver')
    await launch(exercise('disk-cache'))
    independentTLS.verify()
  } finally {
    independentTLS.close()
    if (listener.listening) listener.close()
    for (const socket of sockets) socket.destroy()
    proxy.close()
    dns.close()
  }
}
