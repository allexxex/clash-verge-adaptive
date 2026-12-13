import { beforeEach, expect, it, vi } from 'vitest'

import { createStoreReads } from '@/store/store-reads'
import { takeAdaptiveRequest } from '@/services/cmds'

import { useEventBus } from './use-event-bus'

const listen = vi.hoisted(() =>
  vi.fn<
    (name: string, handler: (event: unknown) => void) => Promise<() => void>
  >(() => Promise.resolve(() => {})),
)
const handleNotice = vi.hoisted(() => vi.fn())
const dispatch = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/api/event', () => ({ listen }))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onFocusChanged: vi.fn(() => Promise.resolve(() => {})),
  }),
}))
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useEffect: (effect: () => void | (() => void)) => effect(),
  }
})
vi.mock('@/store/app-store-context', () => ({
  useAppDispatch: () => dispatch,
  useAppReads: () => createStoreReads(dispatch),
}))
vi.mock('@/services/cmds', () => ({
  takeAdaptiveRequest: vi.fn().mockResolvedValue(false),
  getPendingFailures: vi.fn().mockResolvedValue([]),
  getSidecarFailure: vi.fn().mockResolvedValue({ revision: 0, detail: null }),
  getRuntimeState: vi.fn().mockResolvedValue({ mode: 'NotRunning' }),
}))
vi.mock('@/services/query-client', () => ({ revalidateQueryNames: vi.fn() }))

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  listen.mockClear()
  handleNotice.mockClear()
  dispatch.mockClear()
  listen.mockImplementation(() => Promise.resolve(() => {}))
})

it('drains event-only state only after every listener is registered', async () => {
  const registrations: Array<() => void> = []
  listen.mockImplementation(
    () =>
      new Promise((resolve) => {
        registrations.push(() => resolve(() => {}))
      }),
  )

  useEventBus(handleNotice, vi.fn())
  await flush()
  expect(handleNotice).not.toHaveBeenCalled()

  for (const resolve of registrations.slice(0, -1)) resolve()
  await flush()
  expect(handleNotice).not.toHaveBeenCalled()

  registrations.at(-1)?.()
  await flush()
  expect(handleNotice).toHaveBeenCalled()
  expect(dispatch).toHaveBeenCalledWith({
    type: 'pendingFailures/loaded',
    failures: [],
  })
  expect(dispatch).toHaveBeenCalledWith({
    type: 'sidecarFailure/loaded',
    snapshot: { revision: 0, detail: null },
  })
})

it('consumes a pending adaptive tray request once across cold start and live events', async () => {
  const open = vi.fn()
  vi.mocked(takeAdaptiveRequest).mockResolvedValueOnce(true)
  useEventBus(handleNotice, open)
  await flush()
  expect(open).toHaveBeenCalledTimes(1)
  const event = listen.mock.calls.find(
    ([name]) => name === 'verge://adaptive-requested',
  )
  expect(event).toBeDefined()
  event?.[1]({ payload: null })
  await flush()
  expect(open).toHaveBeenCalledTimes(1)
  vi.mocked(takeAdaptiveRequest).mockResolvedValueOnce(true)
  event?.[1]({ payload: null })
  await flush()
  expect(open).toHaveBeenCalledTimes(2)
})
