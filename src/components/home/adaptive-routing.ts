import type { ProxyNodeView, ProxyViewV1 } from '@/types/proxy-view'

export type AdaptiveCandidateIssue =
  | 'noSelection'
  | 'unsupportedProtocol'
  | 'unsupportedTransport'
  | 'chained'
  | 'missingDefinition'
  | 'nameConflict'
  | 'incompatibleCore'
  | 'missingProbe'
  | 'probeConsent'

interface AdaptiveOptions {
  version: unknown
  allowTlsProbe?: boolean
}

export interface AdaptiveCandidate {
  node: string
  protocol?: string
  issue?: AdaptiveCandidateIssue
}

export const ADAPTIVE_TEST_GROUP = 'VERGE-ADAPTIVE-TEST'

const reservedNames = new Set([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'COMPATIBLE',
  'PASS',
  'PASS-RULE',
  'GLOBAL',
  'VERGE-ADAPTIVE',
  ADAPTIVE_TEST_GROUP,
])

export const isSyncStatus = (name: string, server?: unknown) =>
  name === '同步状态（仅展示）' ||
  name === 'cva-sync-status' ||
  name.startsWith('仅展示 · UID ') ||
  (typeof server === 'string' && /^sync\.invalid\.?$/i.test(server.trim()))

export const adaptiveExit = (runtime?: IConfigData | null) => {
  const groups = (runtime as Record<string, unknown> | null | undefined)?.[
    'proxy-groups'
  ]
  if (!Array.isArray(groups)) return
  const route = (groups as Record<string, unknown>[]).find(
    (group) =>
      group?.name === 'VERGE-ADAPTIVE' && group['destination-aware'] === true,
  )
  const exits = route?.proxies
  if (!Array.isArray(exits) || exits.length !== 2 || !exits.includes('DIRECT'))
    return
  const node: unknown = exits.find((name: unknown) => name !== 'DIRECT')
  return typeof node === 'string' && !isSyncStatus(node) ? node : undefined
}

const pinnedDomains = [
  'chatgpt.com',
  'openai.com',
  'oaistatic.com',
  'oaiusercontent.com',
]

export const validAdaptiveNetwork = (network: string) =>
  new TextEncoder().encode(network.trim()).length <= 128 &&
  !/[,\p{Cc}\p{Zl}\p{Zp}]/u.test(network.trim())

export const validAdaptiveRetestMinutes = (minutes: number) =>
  Number.isInteger(minutes) && minutes >= 0 && minutes <= 525600

const selectedDefinition = (proxies: unknown, name: string) => {
  if (!Array.isArray(proxies)) return
  const matches = (proxies as Record<string, unknown>[]).filter(
    (proxy) => proxy?.name === name,
  )
  return matches.length === 1 ? matches[0] : undefined
}

export const probeCapability = (protocol?: string) => {
  if (protocol === 'Hysteria2') return 'destination-hysteria2-tls'
  if (protocol === 'Vmess') return 'destination-vmess-tls'
  if (protocol === 'Vless') return 'destination-vless-tls'
  return undefined
}

export const adaptiveProbeConsent = (
  node: string,
  protocol: string | undefined,
  saved?: { node: string; probe: boolean },
) => (saved?.node === node ? saved.probe : Boolean(probeCapability(protocol)))

const capabilitiesOf = (version: unknown) => {
  if (!version || typeof version !== 'object' || !('capabilities' in version)) {
    return []
  }
  return Array.isArray(version.capabilities) ? version.capabilities : []
}

type Definition = Record<string, unknown>

export const adaptiveRecord = (view?: ProxyViewV1, name?: string) => {
  if (!view || !name) return
  return Object.values(view.records).find(
    (record) =>
      record.name === name &&
      record.source.kind === 'core' &&
      record.source.proxyName === name,
  )
}

function checkNode(
  name: string,
  definition: Definition | undefined,
  record: ProxyNodeView | undefined,
  options: AdaptiveOptions,
): AdaptiveCandidate {
  const result: AdaptiveCandidate = { node: name, protocol: record?.type }
  if (
    !name ||
    name !== name.trim() ||
    /[,\p{Cc}\p{Zl}\p{Zp}]/u.test(name) ||
    reservedNames.has(name.toUpperCase()) ||
    isSyncStatus(name, definition?.server)
  ) {
    return { ...result, issue: 'nameConflict' }
  }
  if (
    !definition ||
    !record ||
    record.source.kind !== 'core' ||
    record.source.proxyName !== name
  ) {
    return { ...result, issue: 'missingDefinition' }
  }
  const requiredProbe = probeCapability(record.type)
  if (!requiredProbe && !['Http', 'Socks5'].includes(record.type)) {
    return { ...result, issue: 'unsupportedProtocol' }
  }
  if (
    (record.type === 'Vless' || record.type === 'Vmess') &&
    definition.network !== undefined &&
    definition.network !== '' &&
    definition.network !== 'tcp' &&
    definition.network !== 'ws'
  ) {
    return { ...result, issue: 'unsupportedTransport' }
  }
  if (
    definition.type !== record.type.toLowerCase() ||
    Object.entries(definition).some(
      ([key, value]) => key.toLowerCase() === 'dialer-proxy' && value !== '',
    ) ||
    record.tfo ||
    record.smux ||
    definition.tfo ||
    (definition.smux as { enabled?: boolean } | undefined)?.enabled
  ) {
    return { ...result, issue: 'chained' }
  }
  const capabilities = capabilitiesOf(options.version)
  if (
    !capabilities.includes('destination-aware') ||
    !capabilities.includes('destination-persistence-v4')
  ) {
    return { ...result, issue: 'incompatibleCore' }
  }
  if (requiredProbe) {
    if (!capabilities.includes(requiredProbe)) {
      return { ...result, issue: 'missingProbe' }
    }
    if (!options.allowTlsProbe) return { ...result, issue: 'probeConsent' }
  }
  return result
}

export const getAdaptiveCandidate = (
  runtime: Record<string, unknown> | null | undefined,
  view: ProxyViewV1 | undefined,
  name: string,
  options: AdaptiveOptions,
): AdaptiveCandidate => {
  if (!name) return { node: '', issue: 'noSelection' }
  return checkNode(
    name,
    selectedDefinition(runtime?.proxies, name),
    adaptiveRecord(view, name),
    options,
  )
}

function protocolLabel(type?: string, definition?: Definition) {
  if (type !== 'Vmess' && type !== 'Vless') return type
  const protocol = type === 'Vmess' ? 'VMess' : 'VLESS'
  if (!definition) return protocol
  const network = definition.network || 'tcp'
  if (typeof network !== 'string') return protocol
  const transport = network.toUpperCase()
  const secure = definition.tls === true ? ' · TLS' : ''
  return `${protocol} · ${transport}${secure}`
}

// A group may contain another group or be absent. Index core records once
// and keep the subscription's node order without consulting any selector.
export const adaptiveNodes = (
  runtime: Record<string, unknown> | null | undefined,
  view: ProxyViewV1 | undefined,
  version: unknown,
) => {
  const records = new Map<string, ProxyNodeView>()
  for (const record of Object.values(view?.records ?? {})) {
    if (record.source.kind === 'core') records.set(record.name, record)
  }
  const definitions = new Map<string, Definition | undefined>()
  const proxies = runtime?.proxies
  if (Array.isArray(proxies)) {
    for (const definition of proxies) {
      const name = definition?.name
      if (
        typeof name !== 'string' ||
        !name ||
        reservedNames.has(name.toUpperCase()) ||
        isSyncStatus(name, definition.server)
      )
        continue
      if (
        ['direct', 'reject', 'reject-drop', 'pass', 'dns'].includes(
          definition.type,
        )
      )
        continue
      definitions.set(name, definitions.has(name) ? undefined : definition)
    }
  }
  return Array.from(definitions, ([name, definition]) => {
    const record = records.get(name)
    return {
      ...checkNode(name, definition, record, { version, allowTlsProbe: true }),
      label: protocolLabel(record?.type, definition),
      record,
    }
  })
}

export const buildAdaptiveTestConfig = (
  runtime: Record<string, unknown>,
  view: ProxyViewV1 | undefined,
  nodeName: string,
  options: AdaptiveOptions,
): Record<string, unknown> => {
  const candidate = getAdaptiveCandidate(runtime, view, nodeName, options)
  if (candidate.issue || !candidate.node) {
    throw new Error(candidate.issue ?? 'noSelection')
  }
  const node = candidate.node
  const definition = selectedDefinition(runtime.proxies, node)
  if (!definition) throw new Error('missingDefinition')
  const probe = Boolean(probeCapability(candidate.protocol))
  // Only the selected leaf crosses the boundary from the active profile.
  return {
    mode: 'rule',
    'bind-address': '127.0.0.1',
    'allow-lan': false,
    port: 0,
    'socks-port': 0,
    'mixed-port': 17898,
    'redir-port': 0,
    'tproxy-port': 0,
    tun: { enable: false },
    sniffer: {
      enable: true,
      'parse-pure-ip': true,
      'force-dns-mapping': true,
      'override-destination': true,
      sniff: { TLS: { ports: [443] }, QUIC: { ports: [443] } },
      'skip-dst-address': [
        '127.0.0.0/8',
        '10.0.0.0/8',
        '172.16.0.0/12',
        '192.168.0.0/16',
        '169.254.0.0/16',
        '::1/128',
        'fc00::/7',
        'fe80::/10',
      ],
    },
    profile: { 'store-selected': false },
    proxies: [structuredClone(definition)],
    'proxy-groups': [
      {
        name: ADAPTIVE_TEST_GROUP,
        type: 'fallback',
        'destination-aware': true,
        'destination-memory-network-auto': true,
        ...(probe && { 'destination-tls-probe': true }),
        proxies: probe ? [node, 'DIRECT'] : ['DIRECT', node],
      },
    ],
    rules: [
      ...pinnedDomains.map((domain) => `DOMAIN-SUFFIX,${domain},${node}`),
      `NETWORK,UDP,${node}`,
      // Mihomo skips a rule whose target does not support UDP.
      'NETWORK,UDP,REJECT',
      `MATCH,${ADAPTIVE_TEST_GROUP}`,
    ],
  }
}
