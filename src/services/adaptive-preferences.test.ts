import { beforeEach, expect, it, vi } from 'vitest'

import { enableAdaptiveMode, getAdaptiveSelection } from './cmds'

const commands = vi.hoisted(() => ({
  getAdaptiveProfilePreferences: vi.fn(),
  patchClashConfig: vi.fn(),
}))
vi.mock('./bindings', () => ({ commands }))
vi.mock('@/services/notice-service', () => ({ showNotice: {} }))
vi.mock('@/utils/debug', () => ({ debugLog: vi.fn() }))

beforeEach(() => vi.resetAllMocks())

it('restores the persisted settings together with the selected node', async () => {
  vi.mocked(commands.getAdaptiveProfilePreferences).mockResolvedValue([
    'profile',
    'selected',
    true,
    true,
    'office',
    10,
    false,
  ])
  expect(await getAdaptiveSelection('profile')).toEqual({
    profile: 'profile',
    node: 'selected',
    pin: true,
    persist: true,
    network: 'office',
    retestMinutes: 10,
    probe: false,
  })
  expect(commands.getAdaptiveProfilePreferences).toHaveBeenCalledWith('profile')
  vi.mocked(commands.getAdaptiveProfilePreferences).mockResolvedValue(null)
  expect(await getAdaptiveSelection('profile')).toBeNull()
})

it('keeps saved profile settings separate when reads finish out of order', async () => {
  let finishA!: (
    value: [string, string, boolean, boolean, string, number, boolean],
  ) => void
  const pendingA = new Promise<
    [string, string, boolean, boolean, string, number, boolean]
  >((resolve) => {
    finishA = resolve
  })
  commands.getAdaptiveProfilePreferences.mockImplementation(
    (profile: string) =>
      profile === 'A'
        ? pendingA
        : Promise.resolve(['B', 'node B', true, true, 'office', 60, true]),
  )
  const readingA = getAdaptiveSelection('A')
  expect(await getAdaptiveSelection('B')).toMatchObject({
    profile: 'B',
    persist: true,
    retestMinutes: 60,
  })
  finishA(['A', 'node A', false, false, 'home', 10, false])
  expect(await readingA).toMatchObject({
    profile: 'A',
    persist: false,
    retestMinutes: 10,
  })
  expect(commands.patchClashConfig).not.toHaveBeenCalled()
})

it('rejects a reply for another profile instead of using its preferences as defaults', async () => {
  commands.getAdaptiveProfilePreferences.mockResolvedValue([
    'A',
    'node A',
    true,
    false,
    '',
    10,
    false,
  ])
  await expect(getAdaptiveSelection('B')).rejects.toThrow('different profile')
  expect(commands.patchClashConfig).not.toHaveBeenCalled()
})

it('defaults new selections to persistent learning without scheduled comparisons', async () => {
  await enableAdaptiveMode('profile', 'node A', false, true)
  expect(commands.patchClashConfig).toHaveBeenLastCalledWith({
    mode: 'adaptive',
    'verge-adaptive': {
      profile: 'profile',
      node: 'node A',
      probe: false,
      pin: true,
      persist: true,
      network: '',
      retest_minutes: 0,
    },
  })
})

it('preserves explicit opt-out and the interval when switching the selected node', async () => {
  commands.getAdaptiveProfilePreferences.mockResolvedValue([
    'profile',
    'node A',
    false,
    false,
    'office',
    10,
    false,
  ])
  const saved = await getAdaptiveSelection('profile')
  expect(saved).toMatchObject({ persist: false, retestMinutes: 10 })
  if (!saved) throw new Error('missing saved selection')
  await enableAdaptiveMode(
    saved.profile,
    'node B',
    true,
    saved.pin,
    saved.persist,
    saved.network,
    saved.retestMinutes,
  )
  expect(commands.patchClashConfig).toHaveBeenLastCalledWith({
    mode: 'adaptive',
    'verge-adaptive': {
      profile: 'profile',
      node: 'node B',
      probe: true,
      pin: false,
      persist: false,
      network: 'office',
      retest_minutes: 10,
    },
  })
})

it('keeps permanent learning when saving other preferences', async () => {
  commands.getAdaptiveProfilePreferences.mockResolvedValue([
    'profile',
    'node A',
    true,
    true,
    '',
    0,
    false,
  ])
  const saved = await getAdaptiveSelection('profile')
  expect(saved?.retestMinutes).toBe(0)
  if (!saved) throw new Error('missing saved selection')
  await enableAdaptiveMode(
    saved.profile,
    saved.node,
    false,
    false,
    saved.persist,
    'home',
    saved.retestMinutes,
  )
  expect(commands.patchClashConfig).toHaveBeenCalledOnce()
  expect(commands.patchClashConfig).toHaveBeenLastCalledWith({
    mode: 'adaptive',
    'verge-adaptive': {
      profile: 'profile',
      node: 'node A',
      probe: false,
      pin: false,
      persist: true,
      network: 'home',
      retest_minutes: 0,
    },
  })
})

it('sends only the interval change while preserving legacy probe and network values', async () => {
  commands.getAdaptiveProfilePreferences.mockResolvedValue([
    'profile',
    'HTTP node',
    true,
    false,
    ' home ',
    0,
    true,
  ])
  const saved = await getAdaptiveSelection('profile')
  if (!saved) throw new Error('missing saved selection')
  await enableAdaptiveMode(
    saved.profile,
    saved.node,
    saved.probe,
    saved.pin,
    saved.persist,
    saved.network,
    10,
  )
  expect(commands.patchClashConfig).toHaveBeenCalledExactlyOnceWith({
    mode: 'adaptive',
    'verge-adaptive': {
      profile: 'profile',
      node: 'HTTP node',
      probe: true,
      pin: true,
      persist: false,
      network: ' home ',
      retest_minutes: 10,
    },
  })
})
