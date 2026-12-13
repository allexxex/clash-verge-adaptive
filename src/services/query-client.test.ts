import { expect, it, vi } from 'vitest'

import { revalidateQueryNames } from './query-client'

const transport = vi.hoisted(() => ({ mutate: vi.fn() }))
vi.mock('swr', () => ({ default: vi.fn(), mutate: transport.mutate }))

it('refreshes every profile in the requested query family without clearing cached settings', () => {
  revalidateQueryNames(['getAdaptiveSelection', 'getClashMode'])
  expect(transport.mutate).toHaveBeenCalledOnce()
  const [matches, ...argumentsAfterKey] = transport.mutate.mock.calls[0]
  expect(argumentsAfterKey).toEqual([])
  expect(matches(['getAdaptiveSelection', 'A'])).toBe(true)
  expect(matches(['getAdaptiveSelection', 'B'])).toBe(true)
  expect(matches(['getClashMode'])).toBe(true)
  expect(matches(['getProfiles'])).toBe(false)
  expect(matches(undefined)).toBe(false)
})
