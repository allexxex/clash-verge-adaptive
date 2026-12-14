import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'

import { AdaptiveNodePicker } from './adaptive-routing-dialog'

type SavedSelection = {
  profile: string
  node: string
  pin: boolean
  persist: boolean
  network: string
  retestMinutes: number
  probe: boolean
}

const state = vi.hoisted(() => ({
  profile: 'A',
  saved: undefined as SavedSelection | null | undefined,
  fetching: false,
  error: undefined as Error | undefined,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/hooks/use-verge', () => ({ useVerge: () => ({}) }))
vi.mock('@/hooks/use-profiles', () => ({
  useProfiles: () => ({ current: { uid: state.profile } }),
}))
vi.mock('@/hooks/use-clash', () => ({
  useAdaptiveSelection: () => ({
    data: state.saved,
    isFetching: state.fetching,
    error: state.error,
  }),
  useClashMode: () => ({ data: 'adaptive', isPending: false }),
  useCoreVersion: () => ({
    data: { capabilities: ['destination-aware', 'destination-persistence-v4'] },
    isFetching: false,
  }),
  useRuntimeConfig: () => ({
    data: {
      proxies: [
        { name: 'selected', type: 'http', server: '127.0.0.1', port: 18080 },
      ],
      'proxy-groups': [
        {
          name: 'VERGE-ADAPTIVE',
          'destination-aware': true,
          proxies: ['DIRECT', 'selected'],
        },
      ],
    },
    isFetching: false,
  }),
}))
vi.mock('@/providers/app-data-context', () => ({
  useProxiesData: () => ({
    proxyView: {
      records: {
        selected: {
          name: 'selected',
          type: 'Http',
          source: { kind: 'core', proxyName: 'selected' },
        },
      },
    },
    isProxyViewPending: false,
    isProxyViewError: false,
  }),
}))

const render = () =>
  renderToStaticMarkup(
    createElement(AdaptiveNodePicker, {
      applying: false,
      onApply: vi.fn(),
    }),
  )
const nodeButton = (html: string) =>
  html.match(/<button[^>]*data-adaptive-node="selected"[^>]*>/)?.[0]
const persistenceInput = (html: string) =>
  html.match(
    /<span[^>]*data-adaptive-action="persist"[\s\S]*?<input[^>]*>/,
  )?.[0]
const intervalInput = (html: string) =>
  html.match(/<input[^>]*data-adaptive-action="retest-minutes"[^>]*>/)?.[0]
const saved = (
  profile: string,
  persist: boolean,
  retestMinutes: number,
): SavedSelection => ({
  profile,
  node: 'selected',
  pin: true,
  persist,
  network: '',
  retestMinutes,
  probe: false,
})

beforeEach(() => {
  state.profile = 'A'
  state.saved = undefined
  state.fetching = false
  state.error = undefined
})

it('hides draft defaults and blocks node application until the profile read completes', () => {
  const html = render()
  expect(html).toContain('data-adaptive-settings-state="loading"')
  expect(html).toContain('data-adaptive-publisher=')
  expect(persistenceInput(html)).toBeUndefined()
  expect(nodeButton(html)).toContain('disabled=""')
})

it('keeps publisher controls mounted before a profile or node is selected', () => {
  state.profile = ''
  state.saved = null
  const html = render()
  expect(html).toContain('data-adaptive-publisher=')
  expect(html).toContain('data-publisher-action="open"')
  expect(html).toContain('data-publisher-action="stop"')
  expect(nodeButton(html)).toBeUndefined()
})

it('keeps a saved false value and the profile interval visible without claiming who disabled it', () => {
  state.saved = saved('A', false, 10)
  const html = render()
  expect(persistenceInput(html)).toBeDefined()
  expect(persistenceInput(html)).not.toContain('checked=""')
  expect(intervalInput(html)).toContain('value="10"')
  expect(html).toContain('home.components.adaptiveRouting.persistSavedOff')
  expect(nodeButton(html)).not.toContain('disabled=""')
})

it('does not display or apply another subscription settings while switching A to B and back', () => {
  state.saved = saved('A', false, 10)
  expect(intervalInput(render())).toContain('value="10"')
  state.profile = 'B'
  let html = render()
  expect(persistenceInput(html)).toBeUndefined()
  expect(nodeButton(html)).toContain('disabled=""')
  state.saved = saved('B', true, 60)
  html = render()
  expect(persistenceInput(html)).toContain('checked=""')
  expect(intervalInput(html)).toContain('value="60"')
  state.profile = 'A'
  state.saved = saved('A', false, 10)
  html = render()
  expect(persistenceInput(html)).not.toContain('checked=""')
  expect(intervalInput(html)).toContain('value="10"')
})

it('uses defaults only after confirming there is no saved selection', () => {
  state.saved = null
  const html = render()
  expect(persistenceInput(html)).toContain('checked=""')
  expect(intervalInput(html)).toBeUndefined()
  expect(nodeButton(html)).not.toContain('disabled=""')
})

it('does not turn unchanged whitespace in a saved network label into an implicit edit', () => {
  state.saved = { ...saved('A', true, 10), network: ' home ' }
  expect(render()).not.toContain(
    'home.components.adaptiveRouting.settingsDraft',
  )
})

it('keeps selection disabled when reading settings fails', () => {
  state.error = new Error('settings unavailable')
  const html = render()
  expect(persistenceInput(html)).toBeUndefined()
  expect(nodeButton(html)).toBeUndefined()
  expect(html).toContain('home.components.clashMode.errors.communication')
})

it('offers per-node and batch latency checks separately from selection', () => {
  state.saved = saved('A', true, 0)
  const html = render()
  expect(html).toContain('data-adaptive-action="test-all"')
  expect(html).toMatch(
    /data-adaptive-node="selected"[\s\S]*?<\/button>[\s\S]*?<button[^>]*data-adaptive-action="test-node"/,
  )
  expect(html).toContain('home.components.adaptiveRouting.untested')
})
