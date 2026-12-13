import { beforeEach, expect, it, vi } from 'vitest'

import { enableAdaptiveMode, getAdaptiveSelection } from './cmds'

const commands = vi.hoisted(() => ({
  getAdaptivePreferences: vi.fn(),
  patchClashConfig: vi.fn(),
}))
vi.mock('./bindings', () => ({ commands }))
vi.mock('@/services/notice-service', () => ({ showNotice: {} }))
vi.mock('@/utils/debug', () => ({ debugLog: vi.fn() }))

beforeEach(() => vi.resetAllMocks())

it('restores the persisted settings together with the selected node', async () => {
  vi.mocked(commands.getAdaptivePreferences).mockResolvedValue([
    'profile',
    'selected',
    true,
    true,
    'office',
  ])
  expect(await getAdaptiveSelection()).toEqual({
    profile: 'profile',
    node: 'selected',
    pin: true,
    persist: true,
    network: 'office',
  })
  vi.mocked(commands.getAdaptivePreferences).mockResolvedValue(null)
  expect(await getAdaptiveSelection()).toBeNull()
})

it('keeps persistence disabled for existing callers and sends explicit settings atomically', async () => {
  await enableAdaptiveMode('profile', 'node A', false, true)
  expect(commands.patchClashConfig).toHaveBeenLastCalledWith({
    mode: 'adaptive',
    'verge-adaptive': {
      profile: 'profile',
      node: 'node A',
      probe: false,
      pin: true,
      persist: false,
      network: '',
    },
  })
  await enableAdaptiveMode('profile', 'node B', true, true, true, 'office')
  expect(commands.patchClashConfig).toHaveBeenLastCalledWith({
    mode: 'adaptive',
    'verge-adaptive': {
      profile: 'profile',
      node: 'node B',
      probe: true,
      pin: true,
      persist: true,
      network: 'office',
    },
  })
})
