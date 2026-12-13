import { Alert, Box, Button, Stack, Typography } from '@mui/material'
import { useLockFn } from 'ahooks'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  adaptivePublisher,
  type AdaptivePublisherAction,
} from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { setCacheData, useQuery } from '@/services/query-client'

const queryKey = ['adaptivePublisher']

export function AdaptivePublisher() {
  const { t } = useTranslation()
  const status = useQuery({
    queryKey,
    queryFn: () => adaptivePublisher('status'),
    retry: false,
    refetchInterval: 5000,
    refetchOnWindowFocus: true,
  })
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const current = status.error ? 'unavailable' : status.data
  const running = current === 'ready' || current === 'scheduled'
  const loading = current === undefined
  const act = useLockFn(
    async (action: Exclude<AdaptivePublisherAction, 'status'>) => {
      setBusy(true)
      setFailed(false)
      try {
        const result = await mutate(() => adaptivePublisher(action), {
          id: 'adaptive-publisher',
          errorNotice: false,
        })
        if (result.ok) await setCacheData(queryKey, result.value)
      } catch {
        setFailed(true)
      } finally {
        setBusy(false)
      }
    },
  )

  return (
    <Box
      data-adaptive-publisher={current ?? 'loading'}
      sx={{ p: 1.5, border: 1, borderColor: 'divider', borderRadius: 2 }}
    >
      <Stack spacing={1}>
        <Typography variant="subtitle2">
          {t('home.components.adaptivePublisher.title')}
        </Typography>
        <Typography variant="body2" role="status" aria-live="polite">
          {loading
            ? t('home.components.adaptivePublisher.loading')
            : t(`home.components.adaptivePublisher.status.${current}`)}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {t('home.components.adaptivePublisher.details')}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {t('home.components.adaptivePublisher.stopDetails')}
        </Typography>
        {failed && (
          <Alert severity="error">
            {t('home.components.adaptivePublisher.actionFailed')}
          </Alert>
        )}
        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
          <Button
            size="small"
            variant="outlined"
            data-publisher-action="start"
            disabled={busy || loading || running}
            onClick={() => void act('start')}
          >
            {current === 'failed'
              ? t('home.components.adaptivePublisher.retry')
              : t('home.components.adaptivePublisher.start')}
          </Button>
          <Button
            size="small"
            data-publisher-action="stop"
            disabled={busy || loading || current === 'disabled'}
            onClick={() => void act('stop')}
          >
            {t('home.components.adaptivePublisher.stop')}
          </Button>
          <Button
            size="small"
            data-publisher-action="open"
            disabled={busy || !running}
            onClick={() => void act('open')}
          >
            {t('home.components.adaptivePublisher.open')}
          </Button>
          <Button
            size="small"
            data-publisher-action="refresh"
            disabled={busy || status.isFetching}
            onClick={() => void status.refetch().catch(() => {})}
          >
            {t('home.components.adaptivePublisher.refresh')}
          </Button>
        </Stack>
      </Stack>
    </Box>
  )
}
