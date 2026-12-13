import { beforeEach, expect, it, vi } from 'vitest'

import { adaptivePublisher } from './cmds'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@/services/notice-service', () => ({ showNotice: {} }))
vi.mock('@/utils/debug', () => ({ debugLog: vi.fn() }))

beforeEach(() => vi.resetAllMocks())

it.each(['status', 'start', 'stop', 'open'] as const)(
  'sends only the %s action, without a URL, token or selected node',
  async (action) => {
    invoke.mockResolvedValue('ready')
    expect(await adaptivePublisher(action)).toBe('ready')
    expect(invoke).toHaveBeenCalledExactlyOnceWith('adaptive_publisher', {
      action,
    })
  },
)

it.each(['disabled', 'ready', 'scheduled', 'failed', 'unavailable'] as const)(
  'preserves the backend %s state',
  async (status) => {
    invoke.mockResolvedValue(status)
    expect(await adaptivePublisher('status')).toBe(status)
  },
)

it('does not expose rejected command details or unexpected sensitive replies', async () => {
  const sensitive = 'https://example.invalid/?token=private'
  invoke.mockRejectedValue(new Error(sensitive))
  await expect(adaptivePublisher('open')).rejects.toThrow(
    'Adaptive publisher command unavailable',
  )
  invoke.mockResolvedValue(sensitive)
  await expect(adaptivePublisher('status')).rejects.toThrow(
    'Adaptive publisher command unavailable',
  )
})
