import { beforeEach, expect, it, vi } from 'vitest'

import { SysproxyPrivilegeDialog } from './sysproxy-privilege-dialog'

const state = vi.hoisted(() => ({
  asked: null as unknown,
  failure: null as unknown,
  dismiss: vi.fn(),
  clear: vi.fn(),
}))
vi.mock('react', () => ({ useSyncExternalStore: () => state.asked }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/components/base', () => ({ BaseDialog: 'dialog' }))
vi.mock('@/components/shared/administrator-instructions', () => ({
  AdministratorInstructions: 'div',
}))
vi.mock('@/pages/_layout/hooks', () => ({
  useDialogFailure: () => ({ failure: state.failure, dismiss: state.dismiss }),
}))
vi.mock('@/services/service-request', () => ({
  clearServiceRequest: state.clear,
  getServiceRequest: vi.fn(),
  subscribeServiceRequest: vi.fn(),
}))

beforeEach(() => {
  vi.clearAllMocks()
  state.asked = null
  state.failure = null
})

it('keeps administrator instructions hidden until a request or permission failure', () => {
  expect(SysproxyPrivilegeDialog().props.open).toBe(false)
  state.failure = { code: 'SYSPROXY_PERMISSION_DENIED' }
  expect(SysproxyPrivilegeDialog().props.open).toBe(true)
})

it('acknowledges TUN instructions without applying a saved request or installing a service', () => {
  state.asked = {
    reason: 'tunNeedsService',
    restore: { enable_tun_mode: true },
  }
  const dialog = SysproxyPrivilegeDialog()
  expect(dialog.props.open).toBe(true)
  expect(dialog.props.okBtn).toBe('shared.actions.close')
  expect(dialog.props.disableCancel).toBe(true)
  dialog.props.onOk()
  expect(state.clear).toHaveBeenCalledTimes(1)
  expect(state.dismiss).toHaveBeenCalledTimes(1)
})
