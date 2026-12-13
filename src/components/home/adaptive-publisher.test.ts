import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'

import type {
  AdaptivePublisherAction,
  AdaptivePublisherStatus,
} from '@/services/cmds'

import { AdaptivePublisher } from './adaptive-publisher'

const state = vi.hoisted(() => ({
  data: undefined as AdaptivePublisherStatus | undefined,
  error: undefined as Error | undefined,
  isFetching: false,
  action: undefined as
    | ((action: Exclude<AdaptivePublisherAction, 'status'>) => Promise<void>)
    | undefined,
  invoke: vi.fn(),
  useQuery: vi.fn(),
  setCacheData: vi.fn(),
  mutate: vi.fn(),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('ahooks', () => ({
  useLockFn: (handler: typeof state.action) => {
    state.action = handler
    return handler
  },
}))
vi.mock('@/services/cmds', () => ({ adaptivePublisher: state.invoke }))
vi.mock('@/services/query-client', () => ({
  useQuery: state.useQuery,
  setCacheData: state.setCacheData,
}))
vi.mock('@/services/mutate', () => ({ mutate: state.mutate }))

const render = () => renderToStaticMarkup(createElement(AdaptivePublisher))
const button = (html: string, action: string) =>
  html.match(
    new RegExp(`<button[^>]*data-publisher-action="${action}"[^>]*>`),
  )?.[0]

beforeEach(() => {
  vi.clearAllMocks()
  state.data = undefined
  state.error = undefined
  state.isFetching = false
  state.action = undefined
  state.useQuery.mockImplementation(() => ({
    data: state.data,
    error: state.error,
    isFetching: state.isFetching,
    refetch: vi.fn().mockResolvedValue({ data: state.data }),
  }))
  state.mutate.mockImplementation(
    async (invoke: () => Promise<AdaptivePublisherStatus>) => ({
      ok: true,
      value: await invoke(),
    }),
  )
})

it('waits for status instead of claiming the publisher is stopped', () => {
  const html = render()
  expect(html).toContain('data-adaptive-publisher="loading"')
  for (const action of ['start', 'stop', 'open']) {
    expect(button(html, action)).toContain('disabled=""')
  }
})

it('offers only local start while disabled', () => {
  state.data = 'disabled'
  const html = render()
  expect(html).toContain('home.components.adaptivePublisher.status.disabled')
  expect(button(html, 'start')).not.toContain('disabled=""')
  expect(button(html, 'stop')).toContain('disabled=""')
  expect(button(html, 'open')).toContain('disabled=""')
})

it.each(['ready', 'scheduled'] as const)(
  'allows opening and stopping %s without a selected node',
  (status) => {
    state.data = status
    const html = render()
    expect(html).toContain(`home.components.adaptivePublisher.status.${status}`)
    expect(button(html, 'start')).toContain('disabled=""')
    expect(button(html, 'open')).not.toContain('disabled=""')
    expect(button(html, 'stop')).not.toContain('disabled=""')
    expect(html).toContain('home.components.adaptivePublisher.stopDetails')
  },
)

it('offers retry and stop after a failed start', () => {
  state.data = 'failed'
  const html = render()
  expect(html).toContain('home.components.adaptivePublisher.retry')
  expect(button(html, 'start')).not.toContain('disabled=""')
  expect(button(html, 'stop')).not.toContain('disabled=""')
  expect(button(html, 'open')).toContain('disabled=""')
})

it('does not display raw status errors or claim stale scheduled uploads are current', () => {
  state.data = 'scheduled'
  state.error = new Error('private management URL')
  const html = render()
  expect(html).toContain('home.components.adaptivePublisher.status.unavailable')
  expect(html).not.toContain('private management URL')
  expect(button(html, 'stop')).not.toContain('disabled=""')
})

it.each(['start', 'stop', 'open'] as const)(
  'serializes %s and publishes only the returned state',
  async (action) => {
    state.data = 'scheduled'
    render()
    state.invoke.mockResolvedValue(action === 'stop' ? 'disabled' : 'ready')
    await state.action!(action)
    expect(state.mutate).toHaveBeenCalledWith(expect.any(Function), {
      id: 'adaptive-publisher',
      errorNotice: false,
    })
    expect(state.invoke).toHaveBeenCalledExactlyOnceWith(action)
    expect(state.setCacheData).toHaveBeenCalledWith(
      ['adaptivePublisher'],
      action === 'stop' ? 'disabled' : 'ready',
    )
  },
)

it('does not publish success when a command fails', async () => {
  render()
  state.invoke.mockRejectedValue(new Error('private backend detail'))
  await expect(state.action!('stop')).resolves.toBeUndefined()
  expect(state.setCacheData).not.toHaveBeenCalled()
})
