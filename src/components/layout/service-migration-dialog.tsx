import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { BaseDialog } from '@/components/base'
import { AdministratorInstructions } from '@/components/shared/administrator-instructions'
import { continueWithSidecar } from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import { useAppReads, useRunState } from '@/store/app-store-context'

export const ServiceMigrationDialog = () => {
  const { t } = useTranslation()
  const [loading, setLoading] = useState(false)
  const { readRunState } = useAppReads()
  const runState = useRunState()

  const handleContinue = async () => {
    setLoading(true)
    try {
      await mutate(() => continueWithSidecar(), {
        id: 'continue-with-sidecar',
        errorNotice: false,
      })
      await readRunState()
    } catch (error) {
      showNotice.error(error)
    } finally {
      setLoading(false)
    }
  }

  return (
    <BaseDialog
      open={loading || Boolean(runState?.serviceNeedsAttention)}
      title={t('layout.components.sysproxyPrivilege.adaptiveTitle')}
      okBtn={t('layout.components.serviceMigration.continueSidecar')}
      disableOk={
        loading ||
        !runState ||
        runState.opInFlight ||
        runState.service === 'unknown'
      }
      disableCancel
      loading={loading}
      onOk={() => void handleContinue()}
    >
      <AdministratorInstructions />
    </BaseDialog>
  )
}
