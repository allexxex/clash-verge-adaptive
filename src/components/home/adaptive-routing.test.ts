import { describe, expect, it } from 'vitest'

import { getDecisionKey } from '@/components/connection/connection-row-view'
import type { ProxyViewV1 } from '@/types/proxy-view'

import {
  ADAPTIVE_TEST_GROUP,
  adaptiveExit,
  adaptiveNodes,
  adaptiveProbeConsent,
  buildAdaptiveTestConfig,
  getAdaptiveCandidate,
  validAdaptiveNetwork,
  validAdaptiveRetestMinutes,
} from './adaptive-routing'

const basic = {
  version: {
    capabilities: ['destination-persistence-v4', 'destination-aware'],
  },
}

describe('adaptive comparison intervals', () => {
  it('keeps the saved probe flag for settings-only updates and derives it for a new node', () => {
    const legacy = { node: 'selected', probe: true }
    expect(adaptiveProbeConsent('selected', 'Http', legacy)).toBe(true)
    expect(adaptiveProbeConsent('other-http', 'Http', legacy)).toBe(false)
    expect(adaptiveProbeConsent('other-vless', 'Vless', legacy)).toBe(true)
    expect(
      adaptiveProbeConsent('selected', 'Vless', {
        node: 'selected',
        probe: false,
      }),
    ).toBe(false)
  })

  it('accepts permanent learning and whole-minute intervals within the limit', () => {
    for (const minutes of [0, 1, 10, 525600]) {
      expect(validAdaptiveRetestMinutes(minutes)).toBe(true)
    }
  })

  it('rejects negative, fractional, nonfinite and oversized intervals', () => {
    for (const minutes of [-1, 0.5, 10.1, 525601, NaN, Infinity]) {
      expect(validAdaptiveRetestMinutes(minutes)).toBe(false)
    }
  })
})

describe('adaptive network labels', () => {
  it('accepts automatic mode, trims padding and counts UTF-8 bytes', () => {
    expect(validAdaptiveNetwork('')).toBe(true)
    expect(validAdaptiveNetwork('  home  ')).toBe(true)
    expect(validAdaptiveNetwork('家'.repeat(42))).toBe(true)
    expect(validAdaptiveNetwork('家'.repeat(43))).toBe(false)
    expect(validAdaptiveNetwork('x'.repeat(129))).toBe(false)
  })

  it('rejects labels that cannot safely identify a network scope', () => {
    for (const label of [
      'home,office',
      'home\noffice',
      'a\u0000b',
      'a\u2028b',
    ]) {
      expect(validAdaptiveNetwork(label)).toBe(false)
    }
  })
})
const advanced = {
  version: {
    capabilities: [
      'destination-persistence-v4',
      'destination-aware',
      'destination-vless-tls',
    ],
  },
}

const expectedRules = [
  'DOMAIN-SUFFIX,chatgpt.com,selected',
  'DOMAIN-SUFFIX,openai.com,selected',
  'DOMAIN-SUFFIX,oaistatic.com,selected',
  'DOMAIN-SUFFIX,oaiusercontent.com,selected',
  'NETWORK,UDP,selected',
  'NETWORK,UDP,REJECT',
  `MATCH,${ADAPTIVE_TEST_GROUP}`,
]

function fixture(selected = 'selected') {
  const runtime = {
    proxies: [
      { name: 'selected', type: 'http', server: '127.0.0.1', port: 18080 },
      {
        name: 'unselected-nat',
        type: 'socks5',
        server: '127.0.0.1',
        port: 18081,
      },
    ],
    'proxy-groups': [
      {
        name: 'Manual',
        type: 'select',
        proxies: ['selected', 'unselected-nat'],
      },
    ],
    rules: [
      'DOMAIN-SUFFIX,chatgpt.com,REJECT',
      'RULE-SET,subscription,unselected-nat',
      'GEOIP,CN,DIRECT',
      'NETWORK,UDP,DIRECT',
      'MATCH,unselected-nat',
    ],
    'external-controller-pipe': 'test-pipe',
    'external-controller': '127.0.0.1:19090',
    listeners: [{ name: 'existing-listener', port: 19080 }],
    'post-up': ['existing-hook'],
    tun: { enable: true },
    'tuic-server': { enable: true, listen: ':8088' },
    ntp: { enable: true, 'write-to-system': true },
    profile: { 'store-selected': true },
    dns: { enable: true, listen: '127.0.0.1:1053' },
  }
  const view = {
    groups: [
      {
        name: 'Manual',
        type: 'Selector',
        now: selected,
        members: [
          { kind: 'node', name: 'selected', recordId: 'selected' },
          { kind: 'node', name: 'unselected-nat', recordId: 'nat' },
        ],
      },
    ],
    records: {
      selected: {
        name: 'selected',
        type: 'Http',
        source: { kind: 'core', proxyName: 'selected' },
      },
      nat: {
        name: 'unselected-nat',
        type: 'Socks5',
        source: { kind: 'core', proxyName: 'unselected-nat' },
      },
    },
  } as unknown as ProxyViewV1
  return { runtime, view }
}

describe('live adaptive exit', () => {
  const route = (proxies: string[], enabled = true) =>
    ({
      'proxy-groups': [
        { name: 'Manual', proxies: ['Mainland NAT', 'SG 03'] },
        {
          name: 'VERGE-ADAPTIVE',
          'destination-aware': enabled,
          proxies,
        },
      ],
    }) as unknown as IConfigData

  it('shows the active leaf for both candidate orders', () => {
    expect(adaptiveExit(route(['DIRECT', 'SG 03']))).toBe('SG 03')
    expect(adaptiveExit(route(['SG 04', 'DIRECT']))).toBe('SG 04')
  })

  it.each([
    ['同步状态（仅展示）', '127.0.0.1'],
    ['cva-sync-status', '127.0.0.1'],
    ['仅展示 · UID 0123456789AB · 待首次同步', '127.0.0.1'],
    ['renamed', 'SYNC.invalid.'],
  ])('never offers or exports a status placeholder as %s', (name, server) => {
    const { runtime, view } = fixture()
    Object.assign(runtime.proxies[1], { name, server })
    Object.assign(view.records.nat, {
      name,
      source: { kind: 'core', proxyName: name },
    })
    expect(
      adaptiveNodes(runtime, view, basic.version).map((row) => row.node),
    ).toEqual(['selected'])
    expect(() => buildAdaptiveTestConfig(runtime, view, name, basic)).toThrow(
      'nameConflict',
    )
    if (server === '127.0.0.1') {
      expect(adaptiveExit(route(['DIRECT', name]))).toBeUndefined()
    }
  })

  it('never guesses a leaf from the subscription default', () => {
    expect(adaptiveExit(null)).toBeUndefined()
    expect(
      adaptiveExit(route(['Mainland NAT', 'DIRECT'], false)),
    ).toBeUndefined()
    expect(adaptiveExit(route(['SG 03', 'Mainland NAT']))).toBeUndefined()
    expect(
      adaptiveExit(route(['DIRECT', 'SG 03', 'Mainland NAT'])),
    ).toBeUndefined()
    expect(adaptiveExit(route(['DIRECT', 'DIRECT']))).toBeUndefined()
  })
})

describe('adaptive test configuration', () => {
  it('does not export saved desktop learning preferences into the core configuration', () => {
    const { runtime, view } = fixture()
    const result = buildAdaptiveTestConfig(
      {
        ...runtime,
        'verge-adaptive': {
          profile: 'profile',
          node: 'selected',
          persist: false,
          retest_minutes: 10,
        },
      },
      view,
      'selected',
      basic,
    )
    expect(result).not.toHaveProperty('verge-adaptive')
    expect(result['proxy-groups']).toEqual([
      expect.objectContaining({
        'destination-memory-network-auto': true,
      }),
    ])
    expect(
      (result['proxy-groups'] as Record<string, unknown>[])[0],
    ).not.toHaveProperty('destination-network-auto')
  })

  it('isolates the selected leaf and rules without modifying the profile', () => {
    const { runtime, view } = fixture()
    const original = structuredClone(runtime)
    const result = buildAdaptiveTestConfig(runtime, view, 'selected', basic)
    expect(result.proxies).toEqual([runtime.proxies[0]])
    expect((result.proxies as unknown[])[0]).not.toBe(runtime.proxies[0])
    expect(result['proxy-groups']).toEqual([
      {
        name: ADAPTIVE_TEST_GROUP,
        type: 'fallback',
        'destination-aware': true,
        'destination-memory-network-auto': true,
        proxies: ['DIRECT', 'selected'],
      },
    ])
    expect(result.rules).toEqual(expectedRules)
    expect(result.tun).toEqual({ enable: false })
    expect(result.sniffer).toMatchObject({
      enable: true,
      'parse-pure-ip': true,
      'override-destination': true,
      sniff: { TLS: { ports: [443] }, QUIC: { ports: [443] } },
    })
    expect(result['mixed-port']).toBe(17898)
    expect(result).not.toHaveProperty('external-controller')
    expect(result).not.toHaveProperty('external-controller-pipe')
    expect(result).not.toHaveProperty('listeners')
    expect(result).not.toHaveProperty('post-up')
    expect(result).not.toHaveProperty('tuic-server')
    expect(result).not.toHaveProperty('ntp')
    expect(result.profile).toEqual({ 'store-selected': false })
    expect(result).not.toHaveProperty('dns')
    expect(runtime).toEqual(original)
  })

  it('is invariant to subscription rules, providers and ordinary mode', () => {
    const { runtime, view } = fixture()
    const expected = buildAdaptiveTestConfig(runtime, view, 'selected', basic)
    for (const mode of ['rule', 'global', 'direct']) {
      for (const rules of [
        undefined,
        [],
        ['MATCH,DIRECT'],
        ['DOMAIN,a.test,REJECT'],
      ]) {
        const profile = {
          ...runtime,
          mode,
          rules,
          'proxy-groups': [{ name: ADAPTIVE_TEST_GROUP }],
          'rule-providers': { subscription: { type: 'http' } },
          'proxy-providers': { other: { type: 'http' } },
          'sub-rules': { nested: ['MATCH,unselected-nat'] },
          hosts: { 'chatgpt.com': '127.0.0.1' },
          sniffer: { enable: false, 'skip-domain': ['+.openai.com'] },
        }
        const original = structuredClone(profile)
        expect(
          buildAdaptiveTestConfig(profile, view, 'selected', basic),
        ).toEqual(expected)
        expect(profile).toEqual(original)
      }
    }
  })

  it('rejects absent or incompatible core capabilities', () => {
    const { runtime, view } = fixture()
    for (const version of [
      undefined,
      { capabilities: 'destination-aware' },
      { capabilities: ['destination-aware'] },
      { capabilities: ['destination-aware', 'destination-persistence-v3'] },
    ]) {
      expect(() =>
        buildAdaptiveTestConfig(runtime, view, 'selected', { version }),
      ).toThrow('incompatibleCore')
    }
  })

  it('requires both a capable core and consent for the selected VLESS leaf', () => {
    const { runtime, view } = fixture()
    view.records.selected.type = 'Vless'
    runtime.proxies[0].type = 'vless'
    expect(getAdaptiveCandidate(runtime, view, 'selected', basic)).toEqual({
      node: 'selected',
      protocol: 'Vless',
      issue: 'missingProbe',
    })
    expect(() =>
      buildAdaptiveTestConfig(runtime, view, 'selected', advanced),
    ).toThrow('probeConsent')
    const result = buildAdaptiveTestConfig(runtime, view, 'selected', {
      ...advanced,
      allowTlsProbe: true,
    })
    expect((result['proxy-groups'] as unknown[]).at(-1)).toEqual({
      name: ADAPTIVE_TEST_GROUP,
      type: 'fallback',
      'destination-aware': true,
      'destination-memory-network-auto': true,
      'destination-tls-probe': true,
      proxies: ['selected', 'DIRECT'],
    })
    expect(result.rules).toEqual(expectedRules)
    for (const network of ['grpc', 'xhttp', 'h2']) {
      Object.assign(runtime.proxies[0], { network })
      expect(
        getAdaptiveCandidate(runtime, view, 'selected', advanced).issue,
      ).toBe('unsupportedTransport')
    }
    Object.assign(runtime.proxies[0], { network: 'ws' })
    expect(
      getAdaptiveCandidate(runtime, view, 'selected', advanced).issue,
    ).toBe('probeConsent')
    view.records.selected.smux = true
    expect(() =>
      buildAdaptiveTestConfig(runtime, view, 'selected', {
        ...advanced,
        allowTlsProbe: true,
      }),
    ).toThrow('chained')
  })

  it.each([
    ['tcp', false, 'VMess · TCP'],
    ['ws', false, 'VMess · WS'],
    ['ws', true, 'VMess · WS · TLS'],
  ] as const)(
    'preserves the selected VMess %s node, TLS=%s',
    (network, tls, label) => {
      const { runtime, view } = fixture()
      view.records.selected.type = 'Vmess'
      Object.assign(runtime.proxies[0], {
        type: 'vmess',
        network,
        tls,
        'ws-opts': { path: '/fixture', headers: { Host: 'edge.lab.test' } },
      })
      const version = {
        capabilities: [
          'destination-persistence-v4',
          'destination-aware',
          'destination-vmess-tls',
        ],
      }
      expect(
        getAdaptiveCandidate(runtime, view, 'selected', advanced).issue,
      ).toBe('missingProbe')
      expect(
        getAdaptiveCandidate(runtime, view, 'selected', { version }).issue,
      ).toBe('probeConsent')
      const row = adaptiveNodes(runtime, view, version)[0]
      expect(row?.issue).toBeUndefined()
      expect(row?.label).toEqual(label)
      const exported = buildAdaptiveTestConfig(runtime, view, 'selected', {
        version,
        allowTlsProbe: true,
      })
      expect(exported.proxies).toEqual([runtime.proxies[0]])
      expect(exported['proxy-groups']).toEqual([
        {
          name: ADAPTIVE_TEST_GROUP,
          type: 'fallback',
          'destination-aware': true,
          'destination-memory-network-auto': true,
          'destination-tls-probe': true,
          proxies: ['selected', 'DIRECT'],
        },
      ])
      expect(exported.rules).toEqual(expectedRules)
    },
  )

  it('rejects incompatible VMess transports and shared connections', () => {
    const { runtime, view } = fixture()
    view.records.selected.type = 'Vmess'
    runtime.proxies[0].type = 'vmess'
    const version = {
      capabilities: [
        'destination-persistence-v4',
        'destination-aware',
        'destination-vmess-tls',
      ],
    }
    const options = { version, allowTlsProbe: true }
    for (const network of ['grpc', 'h2', 'kcp', 'http', false]) {
      Object.assign(runtime.proxies[0], { network })
      expect(
        getAdaptiveCandidate(runtime, view, 'selected', options).issue,
      ).toBe('unsupportedTransport')
    }
    Object.assign(runtime.proxies[0], { network: 'ws', tfo: true })
    expect(getAdaptiveCandidate(runtime, view, 'selected', options).issue).toBe(
      'chained',
    )
  })

  it('only marks the fallback decision as IP-only when the hostname is unavailable', () => {
    expect(getDecisionKey('fallback', '')).toBe(
      'connections.components.decision.ipOnly',
    )
    expect(getDecisionKey('fallback', 'cdn.test')).toBe(
      'connections.components.decision.fallback',
    )
    expect(getDecisionKey('cache', '')).toBe(
      'connections.components.decision.cache',
    )
    expect(getDecisionKey(undefined, '')).toBeUndefined()
  })

  it('distinguishes restart recovery from an in-memory cache hit', () => {
    for (const host of ['cdn.test', '', undefined]) {
      expect(getDecisionKey('disk-cache', host)).toBe(
        'connections.components.decision.disk-cache',
      )
      expect(getDecisionKey('cache', host)).toBe(
        'connections.components.decision.cache',
      )
    }
  })

  it('requires independent Hysteria2 core support and TLS consent', () => {
    const { runtime, view } = fixture()
    view.records.selected.type = 'Hysteria2'
    runtime.proxies[0].type = 'hysteria2'
    const version = {
      capabilities: [
        'destination-persistence-v4',
        'destination-aware',
        'destination-hysteria2-tls',
      ],
    }
    expect(
      getAdaptiveCandidate(runtime, view, 'selected', advanced).issue,
    ).toBe('missingProbe')
    expect(() =>
      buildAdaptiveTestConfig(runtime, view, 'selected', { version }),
    ).toThrow('probeConsent')
    const result = buildAdaptiveTestConfig(runtime, view, 'selected', {
      version,
      allowTlsProbe: true,
    })
    expect(result.proxies).toEqual([runtime.proxies[0]])
    expect(result.rules).toEqual(expectedRules)
    expect(result['proxy-groups']).toEqual([
      {
        name: ADAPTIVE_TEST_GROUP,
        type: 'fallback',
        'destination-aware': true,
        'destination-memory-network-auto': true,
        'destination-tls-probe': true,
        proxies: ['selected', 'DIRECT'],
      },
    ])
    Object.assign(runtime.proxies[0], { 'dialer-proxy': 'unselected-nat' })
    expect(() =>
      buildAdaptiveTestConfig(runtime, view, 'selected', {
        version,
        allowTlsProbe: true,
      }),
    ).toThrow('chained')
  })

  it('selects a leaf without consulting or changing GLOBAL or nested groups', () => {
    const { runtime, view } = fixture()
    view.global = { ...view.groups[0], name: 'GLOBAL', now: 'Manual' }
    view.groups[0].members = []
    for (const now of ['DIRECT', 'REJECT', 'Manual', 'selected']) {
      view.global.now = now
      const original = structuredClone(view)
      const nodes = adaptiveNodes(runtime, view, basic.version)
      expect(nodes.map((row) => row.node)).toEqual([
        'selected',
        'unselected-nat',
      ])
      expect(nodes.every((row) => !row.issue)).toBe(true)
      expect(
        getAdaptiveCandidate(runtime, view, 'unselected-nat', basic),
      ).toEqual({
        node: 'unselected-nat',
        protocol: 'Socks5',
      })
      expect(view).toEqual(original)
    }
  })

  it('lists static nodes without any selector', () => {
    const { runtime, view } = fixture()
    view.groups = []
    runtime['proxy-groups'] = []
    expect(getAdaptiveCandidate(runtime, view, 'selected', basic)).toEqual({
      node: 'selected',
      protocol: 'Http',
    })
    expect(adaptiveNodes(runtime, view, basic.version)).toHaveLength(2)
    expect(getAdaptiveCandidate(runtime, view, '', basic).issue).toBe(
      'noSelection',
    )
  })

  it('keeps unsupported nodes separate and skips built-ins, providers and selectors', () => {
    const { runtime, view } = fixture()
    runtime.proxies.push(
      ...['GLOBAL', 'DIRECT', 'REJECT', 'VERGE-ADAPTIVE'].map((name) => ({
        ...runtime.proxies[0],
        name,
      })),
    )
    runtime.proxies[0].type = 'vmess'
    view.records.selected.type = 'Vmess'
    const nodes = adaptiveNodes(runtime, view, basic.version)
    expect(nodes.map((row) => [row.node, row.issue])).toEqual([
      ['selected', 'missingProbe'],
      ['unselected-nat', undefined],
    ])
    expect(
      adaptiveNodes({ 'proxy-providers': { remote: {} } }, view, basic.version),
    ).toEqual([])
  })

  it('rejects a stale record that points to another node', () => {
    const { runtime, view } = fixture()
    view.records.selected = view.records.nat
    expect(getAdaptiveCandidate(runtime, view, 'selected', basic).issue).toBe(
      'missingDefinition',
    )
  })

  it('follows an explicit new selection in a new export', () => {
    const { runtime, view } = fixture('selected')
    const result = buildAdaptiveTestConfig(
      runtime,
      view,
      'unselected-nat',
      basic,
    )
    expect(result.proxies).toEqual([runtime.proxies[1]])
    expect(result.rules).toContain('NETWORK,UDP,unselected-nat')
    expect(
      (result['proxy-groups'] as { proxies: string[] }[]).at(-1)?.proxies,
    ).toEqual(['DIRECT', 'unselected-nat'])
  })

  it('rejects rule separators, ambiguous whitespace and reserved exits', () => {
    for (const name of [
      'DIRECT',
      'GLOBAL',
      'VERGE-ADAPTIVE',
      ADAPTIVE_TEST_GROUP,
      'a,b',
      'a\nb',
      ' a',
    ]) {
      const { view, runtime } = fixture()
      view.groups[0].now = name
      view.groups[0].members[0].name = name
      view.records.selected.name = name
      view.records.selected.source.proxyName = name
      runtime.proxies[0].name = name
      expect(() => buildAdaptiveTestConfig(runtime, view, name, basic)).toThrow(
        'nameConflict',
      )
    }
  })

  it('rejects chained exits and ambiguous selected names', () => {
    const { runtime, view } = fixture()
    Object.assign(runtime.proxies[0], { 'Dialer-Proxy': 'unselected-nat' })
    expect(getAdaptiveCandidate(runtime, view, 'selected', basic).issue).toBe(
      'chained',
    )
    runtime.proxies.push({ ...runtime.proxies[0] })
    expect(getAdaptiveCandidate(runtime, view, 'selected', basic).issue).toBe(
      'missingDefinition',
    )
    expect(adaptiveNodes(runtime, view, basic.version)[0]?.issue).toBe(
      'missingDefinition',
    )
  })
})
