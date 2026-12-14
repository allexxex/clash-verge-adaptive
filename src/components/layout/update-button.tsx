import { Button } from '@mui/material'
import { useTranslation } from 'react-i18next'

import { useAutomaticUpdateCheck } from '@/hooks/use-update'
import { useSetUpdateState, useUpdateState } from '@/services/states'

import { UpdateViewer } from '../setting/mods/update-viewer'

interface Props {
  className?: string
}

export const UpdateButton = ({ className }: Props) => {
  const { t } = useTranslation()
  const update = useAutomaticUpdateCheck()
  const open = useUpdateState()
  const setOpen = useSetUpdateState()

  return (
    <>
      {open && <UpdateViewer onClose={() => setOpen(false)} />}
      {update && (
        <Button
          className={className}
          color="primary"
          size="small"
          variant="contained"
          title={t('settings.modals.update.title', { version: update.version })}
          onClick={() => setOpen(true)}
        >
          v{update.version}
        </Button>
      )}
    </>
  )
}
