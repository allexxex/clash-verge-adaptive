import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { BaseDialog } from '@/components/base'
import { AdministratorInstructions } from '@/components/shared/administrator-instructions'
import { useDialogFailure } from '@/pages/_layout/hooks'
import {
  clearServiceRequest,
  getServiceRequest,
  subscribeServiceRequest,
} from '@/services/service-request'

export const SysproxyPrivilegeDialog = () => {
  const { t } = useTranslation()
  const { failure, dismiss } = useDialogFailure()
  const asked = useSyncExternalStore(subscribeServiceRequest, getServiceRequest)
  const close = () => {
    clearServiceRequest()
    dismiss()
  }

  return (
    <BaseDialog
      open={Boolean(asked || failure)}
      title={t('layout.components.sysproxyPrivilege.adaptiveTitle')}
      okBtn={t('shared.actions.close')}
      disableCancel
      onOk={close}
      onClose={close}
    >
      <AdministratorInstructions />
    </BaseDialog>
  )
}
