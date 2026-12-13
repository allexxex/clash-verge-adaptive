import { expect, it, vi } from 'vitest'

import { checkForUpdate } from './update'

const transport = vi.hoisted(() => ({ check: vi.fn() }))
vi.mock('@tauri-apps/plugin-updater', () => transport)

it('refuses an update check before contacting an upstream channel', async () => {
  await expect(checkForUpdate()).rejects.toThrow('In-app updates are disabled')
  expect(transport.check).not.toHaveBeenCalled()
})
