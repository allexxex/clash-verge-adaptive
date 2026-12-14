import { expect, it, vi } from 'vitest'

import { checkAppUpdate } from './cmds'
import { checkForUpdate } from './update'

vi.mock('./cmds', () => ({ checkAppUpdate: vi.fn() }))

it('shares an in-flight app check but retries through the app IPC after failure', async () => {
  const check = vi.mocked(checkAppUpdate)
  check.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(null)
  const first = checkForUpdate()
  expect(checkForUpdate()).toBe(first)
  await expect(first).rejects.toThrow('offline')
  await expect(checkForUpdate()).resolves.toBeNull()
  expect(check).toHaveBeenCalledTimes(2)
})
