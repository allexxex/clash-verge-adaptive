import { useSyncExternalStore } from 'react'

import type { ProxyViewV1 } from '../../src/types/proxy-view'

const capabilities = {
  udp: true,
  xudp: false,
  tfo: false,
  mptcp: false,
  smux: false,
}

export const previewNodes = [
  {
    name: 'SG 03',
    type: 'vless',
    server: 'vless.example.test',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000003',
    tls: true,
  },
  {
    name: 'HY2 Test',
    type: 'hysteria2',
    server: 'hy2.example.test',
    port: 443,
    password: 'example-only',
  },
  {
    name: 'HTTP Test',
    type: 'http',
    server: 'connect.example.test',
    port: 443,
  },
  {
    name: 'Mainland NAT',
    type: 'socks5',
    server: 'nat.example.test',
    port: 1080,
  },
] as const

const groupName = '手选出口'

export interface LabSnapshot {
  version: { version?: string; capabilities?: string[] }
  connections: IConnectionsItem[]
}

let state = {
  mode: 'rule',
  selectedNode: 'SG 03',
  target: 'unknown',
  snapshot: undefined as LabSnapshot | undefined,
}
const listeners = new Set<() => void>()

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const getSnapshot = () => state

export const usePreviewState = () =>
  useSyncExternalStore(subscribe, getSnapshot)

export const changePreviewState = (patch: Partial<typeof state>) => {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}

export const previewRuntime = () => ({
  mode: state.mode,
  proxies: previewNodes.map((node) => ({ ...node })),
  'proxy-groups': [
    {
      name: groupName,
      type: 'select',
      proxies: previewNodes.map(({ name }) => name),
    },
  ],
  rules: [
    'DOMAIN-SUFFIX,chatgpt.com,' + groupName,
    'DOMAIN,mainland.example.test,DIRECT',
    'MATCH,' + groupName,
  ],
})

export const previewProxyView = (): ProxyViewV1 => ({
  schemaVersion: 1,
  orderSource: 'runtime',
  providerState: 'ready',
  global: null,
  direct: 'DIRECT',
  groups: [
    {
      name: groupName,
      type: 'Selector',
      now: state.selectedNode,
      history: [],
      members: previewNodes.map(({ name }) => ({
        kind: 'node',
        name,
        recordId: name,
      })),
      ...capabilities,
    },
  ],
  records: Object.fromEntries(
    previewNodes.map(({ name, type }) => [
      name,
      {
        recordId: name,
        name,
        type: {
          vless: 'Vless',
          hysteria2: 'Hysteria2',
          http: 'Http',
          socks5: 'Socks5',
        }[type],
        history: [],
        source: { kind: 'core' as const, proxyName: name },
        ...capabilities,
      },
    ]),
  ),
  standalone: previewNodes.map(({ name }) => name),
  providers: [],
})
