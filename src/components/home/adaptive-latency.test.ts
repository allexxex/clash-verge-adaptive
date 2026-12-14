import { delayProxyByName } from 'tauri-plugin-mihomo-api'
import { expect, it, vi } from 'vitest'

import { measureNode, probeNodes } from './adaptive-latency'

vi.mock('tauri-plugin-mihomo-api', () => ({ delayProxyByName: vi.fn() }))

it('tests each named node directly and distinguishes delay, timeout and errors', async () => {
  const test = vi.mocked(delayProxyByName)
  test
    .mockResolvedValueOnce({ delay: 123 })
    .mockResolvedValueOnce({ delay: 0 })
    .mockRejectedValueOnce(new Error('unavailable'))
  const url = 'https://test.invalid/check'
  const updates = new Map()
  await probeNodes(
    ['one', 'two', 'three'],
    url,
    5000,
    new AbortController().signal,
    (name, result) => updates.set(name, result),
  )
  expect(test.mock.calls).toEqual(
    ['one', 'two', 'three'].map((name) => [name, url, 5000]),
  )
  expect(updates.get('one')).toEqual({ state: 'measured', delay: 123 })
  expect(updates.get('two').state).toBe('timeout')
  expect(updates.get('three').state).toBe('error')
})

it('bounds a hung check and stops queued tests once the profile changes', async () => {
  vi.useFakeTimers()
  try {
    const test = vi.mocked(delayProxyByName).mockClear()
    test.mockImplementation(() => new Promise(() => {}))
    const result = measureNode('node', 'https://test.invalid', 500)
    await vi.advanceTimersByTimeAsync(500)
    expect(await result).toEqual({ state: 'timeout' })
    const controller = new AbortController()
    const update = vi.fn()
    const batch = probeNodes(
      ['a', 'b', 'c', 'd', 'e'],
      'https://test.invalid',
      500,
      controller.signal,
      update,
    )
    controller.abort()
    await vi.advanceTimersByTimeAsync(500)
    await batch
    expect(update).toHaveBeenCalledTimes(4)
    expect(test).toHaveBeenCalledTimes(5)
  } finally {
    vi.useRealTimers()
  }
})
