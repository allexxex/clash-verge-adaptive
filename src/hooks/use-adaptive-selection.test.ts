import { beforeEach, expect, it, vi } from 'vitest'

import { useAdaptiveSelection } from './use-clash'

const hooks = vi.hoisted(() => ({
  useQuery: vi.fn(),
  getAdaptiveSelection: vi.fn().mockResolvedValue(null),
}))
vi.mock('@/services/query-client', () => ({
  useQuery: hooks.useQuery,
  revalidateQuery: vi.fn(),
  setCacheData: vi.fn(),
}))
vi.mock('@/services/cmds', () => ({
  getAdaptiveSelection: hooks.getAdaptiveSelection,
  getClashInfo: vi.fn(),
  getClashMode: vi.fn(),
  getRuntimeConfig: vi.fn(),
  patchClashConfig: vi.fn(),
}))
vi.mock('@/services/mutate', () => ({ mutate: vi.fn() }))
vi.mock('tauri-plugin-mihomo-api', () => ({ getVersion: vi.fn() }))

beforeEach(() => vi.clearAllMocks())

it('uses separate cache keys and explicit reads for each subscription', async () => {
  useAdaptiveSelection('A', true)
  useAdaptiveSelection('B', true)
  const [a, b] = hooks.useQuery.mock.calls.map(([options]) => options)
  expect(a.queryKey).toEqual(['getAdaptiveSelection', 'A'])
  expect(b.queryKey).toEqual(['getAdaptiveSelection', 'B'])
  await a.queryFn()
  await b.queryFn()
  expect(hooks.getAdaptiveSelection.mock.calls).toEqual([['A'], ['B']])
})

it('does not read settings before a profile is available or outside the picker', () => {
  useAdaptiveSelection('', true)
  useAdaptiveSelection('A', false)
  expect(hooks.useQuery.mock.calls.map(([options]) => options.enabled)).toEqual(
    [false, false],
  )
})
