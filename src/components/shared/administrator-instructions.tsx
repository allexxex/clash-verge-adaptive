import { Alert } from '@mui/material'
import { useTranslation } from 'react-i18next'

import getSystem from '@/utils/get-system'

export const AdministratorInstructions = () => {
  const { t } = useTranslation()
  const platform = getSystem()
  const key =
    platform === 'windows'
      ? 'layout.components.sysproxyPrivilege.adaptiveWindows'
      : platform === 'macos'
        ? 'layout.components.sysproxyPrivilege.adaptiveMacos'
        : 'layout.components.sysproxyPrivilege.adaptiveLinux'
  return <Alert severity="info">{t(key)}</Alert>
}
