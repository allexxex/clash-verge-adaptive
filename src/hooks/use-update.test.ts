import { expect, it, vi } from 'vitest'

import { useAutomaticUpdateCheck, useManualUpdateCheck } from './use-update'

const hooks = vi.hoisted(() => ({
  enabled: undefined as boolean | undefined,
  query: vi.fn().mockReturnValue({}),
  check: vi.fn(),
}))
vi.mock('./use-verge', () => ({
  useVerge: () => ({ verge: { auto_check_update: hooks.enabled } }),
}))
vi.mock('@/services/query-client', () => ({
  useQuery: hooks.query,
  fetchCacheData: (_key: string[], read: () => unknown) => read(),
}))
vi.mock('@/services/update', () => ({ checkForUpdate: hooks.check }))

it('only schedules daily background checks after opt-in and keeps manual errors visible', async () => {
  useAutomaticUpdateCheck()
  hooks.enabled = true
  useAutomaticUpdateCheck()
  useManualUpdateCheck()
  const [initial, automatic, manual] = hooks.query.mock.calls.map(
    ([options]) => options,
  )
  expect(initial.enabled).toBe(false)
  expect(automatic.enabled).toBe(true)
  expect(automatic.refetchInterval).toBe(86_400_000)
  expect(automatic.refetchIntervalInBackground).toBe(true)
  expect(manual.queryKey).not.toEqual(automatic.queryKey)
  hooks.check.mockRejectedValue(new Error('offline'))
  await expect(automatic.queryFn()).resolves.toBeNull()
  await expect(manual.queryFn()).rejects.toThrow('offline')
})
