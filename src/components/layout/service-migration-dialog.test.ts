import { useState } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'

import {
  continueWithSidecar,
  getRuntimeState,
  installService,
  reinstallService,
  repairService,
  restartCore,
  type RunState,
} from '@/services/cmds'
import { showNotice } from '@/services/notice-service'

import { ServiceMigrationDialog } from './service-migration-dialog'

const store = vi.hoisted(() => ({
  setLoading: vi.fn(),
  runState: null as RunState | null,
}))

vi.mock('react', () => ({ useState: vi.fn() }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/components/base', () => ({ BaseDialog: 'dialog' }))
vi.mock('@/components/shared/administrator-instructions', () => ({
  AdministratorInstructions: 'div',
}))
vi.mock('@/store/app-store-context', () => ({
  useAppReads: () => ({ readRunState: getRuntimeState }),
  useRunState: () => store.runState,
}))
vi.mock('@/services/cmds', () => ({
  getRuntimeState: vi.fn(),
  continueWithSidecar: vi.fn(),
  installService: vi.fn(),
  reinstallService: vi.fn(),
  repairService: vi.fn(),
  restartCore: vi.fn(),
}))
vi.mock('@/services/mutate', () => ({
  mutate: async (operation: () => Promise<unknown>) => ({
    ok: true,
    value: await operation(),
  }),
}))
vi.mock('@/services/notice-service', () => ({
  showNotice: { error: vi.fn(), success: vi.fn() },
}))

beforeEach(() => {
  vi.resetAllMocks()
  store.runState = {
    service: 'notInstalled',
    mode: 'NotRunning',
    serviceNeedsAttention: true,
    opInFlight: false,
  } as RunState
  vi.mocked(useState).mockReturnValue([false, store.setLoading])
})

it('does not prompt during ordinary sidecar operation', () => {
  store.runState = {
    service: 'notInstalled',
    mode: 'Sidecar',
    serviceNeedsAttention: false,
  } as RunState
  expect(ServiceMigrationDialog().props.open).toBe(false)
})

it('offers ordinary proxy continuation without a service installation action', () => {
  const dialog = ServiceMigrationDialog()
  expect(dialog.props.open).toBe(true)
  expect(dialog.props.title).toBe(
    'layout.components.sysproxyPrivilege.adaptiveTitle',
  )
  expect(dialog.props.okBtn).toBe(
    'layout.components.serviceMigration.continueSidecar',
  )
  expect(dialog.props.disableOk).toBe(false)
  expect(dialog.props.disableCancel).toBe(true)
})

it.each([
  null,
  { service: 'unknown', serviceNeedsAttention: true },
  { service: 'notInstalled', serviceNeedsAttention: true, opInFlight: true },
])('does not start a continuation before the state is settled: %j', (state) => {
  store.runState = state as RunState | null
  expect(ServiceMigrationDialog().props.disableOk).toBe(true)
})

it('continues through the existing sidecar flow exactly once', async () => {
  vi.mocked(continueWithSidecar).mockResolvedValue(undefined)
  ServiceMigrationDialog().props.onOk()
  await vi.waitFor(() =>
    expect(store.setLoading).toHaveBeenLastCalledWith(false),
  )
  expect(continueWithSidecar).toHaveBeenCalledTimes(1)
  expect(getRuntimeState).toHaveBeenCalledTimes(1)
  for (const forbidden of [
    installService,
    reinstallService,
    repairService,
    restartCore,
  ]) {
    expect(forbidden).not.toHaveBeenCalled()
  }
  expect(showNotice.error).not.toHaveBeenCalled()
})

it('reports a failed continuation without installing a service or reporting success', async () => {
  const failure = new Error('fixture core cannot start')
  vi.mocked(continueWithSidecar).mockRejectedValue(failure)
  ServiceMigrationDialog().props.onOk()
  await vi.waitFor(() => expect(showNotice.error).toHaveBeenCalledWith(failure))
  expect(getRuntimeState).not.toHaveBeenCalled()
  expect(installService).not.toHaveBeenCalled()
  expect(showNotice.success).not.toHaveBeenCalled()
  expect(store.setLoading).toHaveBeenLastCalledWith(false)
})
