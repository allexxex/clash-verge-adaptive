import { useState } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'

import {
  cancelUpdateDownload,
  downloadAppUpdate,
  installUpdate,
  restartApp,
} from '@/services/cmds'
import { openExternalUrl } from '@/utils/open-external-url'

import { UpdateViewer } from './update-viewer'

const fixture = vi.hoisted(() => ({
  data: { version: '0.1.4', body: '', manualUrl: null as string | null },
  refetch: vi.fn(),
  error: false,
}))
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useMemo: (fn: () => unknown) => fn(),
  useState: vi.fn(),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }),
}))
vi.mock('@mui/material', () => ({
  Alert: 'aside',
  Button: 'button',
  Box: 'div',
  LinearProgress: 'progress',
}))
vi.mock('ahooks', () => ({ useLockFn: (fn: unknown) => fn }))
vi.mock('@/components/base', () => ({ BaseDialog: 'dialog' }))
vi.mock('@/hooks/use-update', () => ({ useManualUpdateCheck: () => fixture }))
vi.mock('@/services/cmds', () => ({
  downloadAppUpdate: vi.fn(),
  installUpdate: vi.fn(),
  restartApp: vi.fn(),
  cancelUpdateDownload: vi.fn(),
}))
vi.mock('@/services/notice-service', () => ({ showNotice: { error: vi.fn() } }))
vi.mock('@/utils/open-external-url', () => ({
  openExternalUrl: vi.fn(async () => {}),
}))

const close = vi.fn()
const setPhase = vi.fn()
function dialog(phase = 'idle') {
  vi.mocked(useState)
    .mockReturnValueOnce([phase, setPhase])
    .mockReturnValueOnce([false, vi.fn()])
    .mockReturnValueOnce([{ downloaded: 0, total: 0 }, vi.fn()])
  return UpdateViewer({ onClose: close }).props
}

beforeEach(() => {
  vi.resetAllMocks()
  fixture.data.manualUrl = null
  fixture.error = false
})

it('requires a second explicit action after verification even with empty release notes', async () => {
  vi.mocked(downloadAppUpdate).mockResolvedValue('downloaded')
  vi.mocked(installUpdate).mockResolvedValue('installed')
  await dialog().onOk()
  expect(downloadAppUpdate).toHaveBeenCalledWith('0.1.4', expect.any(Function))
  expect(setPhase).toHaveBeenLastCalledWith('ready')
  expect(installUpdate).not.toHaveBeenCalled()
  expect(restartApp).not.toHaveBeenCalled()
  const ready = dialog('ready')
  expect(ready.okBtn).toBe('settings.modals.update.actions.install')
  await ready.onOk()
  expect(installUpdate).toHaveBeenCalledWith('0.1.4', expect.any(Function))
  expect(restartApp).toHaveBeenCalledTimes(1)
})

it.each(['downloading', 'ready'])(
  'discards the package when dismissed while %s',
  async (phase) => {
    await dialog(phase).onClose()
    expect(cancelUpdateDownload).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(installUpdate).not.toHaveBeenCalled()
  },
)

it('rechecks a changed offer without installing it', async () => {
  vi.mocked(installUpdate).mockResolvedValue('update_changed')
  await dialog('ready').onOk()
  expect(fixture.refetch).toHaveBeenCalledTimes(1)
  expect(setPhase).toHaveBeenLastCalledWith('idle')
  expect(restartApp).not.toHaveBeenCalled()
})

it('keeps manual-only packages on the fixed adaptive release page', async () => {
  fixture.data.manualUrl = 'https://example.invalid/untrusted'
  const manual = dialog()
  expect(manual.disableOk).toBe(true)
  await manual.onOk()
  expect(downloadAppUpdate).not.toHaveBeenCalled()
  manual.title.props.children[1].props.onClick()
  expect(openExternalUrl).toHaveBeenCalledWith(
    'https://github.com/allexxex/clash-verge-adaptive/releases/latest',
  )
})

it('offers a manual download and retry when a check fails', async () => {
  fixture.error = true
  const failed = dialog()
  failed.children[1].props.children.props.onClick()
  expect(openExternalUrl).toHaveBeenCalledWith(
    'https://github.com/allexxex/clash-verge-adaptive/releases/latest',
  )
  await failed.onOk()
  expect(fixture.refetch).toHaveBeenCalledTimes(1)
  expect(downloadAppUpdate).not.toHaveBeenCalled()
})

it('does not show an install action after signature failure', async () => {
  vi.mocked(downloadAppUpdate).mockRejectedValue(new Error('invalid signature'))
  await dialog().onOk()
  expect(setPhase).toHaveBeenLastCalledWith('failed')
  expect(installUpdate).not.toHaveBeenCalled()
  expect(dialog('failed').okBtn).toBe('shared.actions.retry')
})
