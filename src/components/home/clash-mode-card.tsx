import DirectionsRounded from '@mui/icons-material/DirectionsRounded'
import LanguageRounded from '@mui/icons-material/LanguageRounded'
import MultipleStopRounded from '@mui/icons-material/MultipleStopRounded'
import RouteRounded from '@mui/icons-material/RouteRounded'
import { Box, Button, ButtonBase, Stack, Typography } from '@mui/material'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import type { TranslationKey } from '@/types/generated/i18n-keys'

import { AdaptiveRoutingDialog } from './adaptive-routing-dialog'
import { CLASH_MODES, type ClashMode } from './clash-mode-model'
import { useModeControls } from './use-mode-controls'

const MODE_META: Record<
  ClashMode,
  { label: TranslationKey; description: TranslationKey }
> = {
  rule: {
    label: 'home.components.clashMode.labels.rule',
    description: 'home.components.clashMode.descriptions.rule',
  },
  global: {
    label: 'home.components.clashMode.labels.global',
    description: 'home.components.clashMode.descriptions.global',
  },
  direct: {
    label: 'home.components.clashMode.labels.direct',
    description: 'home.components.clashMode.descriptions.direct',
  },
  adaptive: {
    label: 'home.components.clashMode.labels.adaptive',
    description: 'home.components.clashMode.descriptions.adaptive',
  },
}

const MODE_ICONS: Record<ClashMode, ReactNode> = {
  rule: <MultipleStopRounded fontSize="small" />,
  global: <LanguageRounded fontSize="small" />,
  direct: <DirectionsRounded fontSize="small" />,
  adaptive: <RouteRounded fontSize="small" />,
}

export const ClashModeCard = ({ preview = false }: { preview?: boolean }) => {
  const { t } = useTranslation()
  const {
    currentMode,
    exit,
    adaptiveOpen,
    setAdaptiveOpen,
    onChangeMode,
    activate,
    switching,
    pending,
  } = useModeControls()
  const modeDescription =
    currentMode === 'adaptive'
      ? exit
        ? t('home.components.clashMode.descriptions.adaptive', { node: exit })
        : t('home.components.adaptiveRouting.unavailable')
      : currentMode
        ? t(MODE_META[currentMode].description)
        : pending
          ? '\u00A0'
          : t('home.components.clashMode.errors.communication')

  const buttonStyles = (mode: ClashMode) => ({
    cursor: 'pointer',
    px: { xs: 0.75, md: 1.5 },
    minWidth: 0,
    whiteSpace: 'nowrap',
    py: 1.2,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1,
    '@container (max-width: 400px)': {
      flexDirection: 'column',
      gap: 0.5,
      px: 0.5,
      flex: '1 1 0',
      '& .MuiTypography-root': {
        fontSize: '0.8rem',
        maxWidth: '100%',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
    },
    bgcolor: mode === currentMode ? 'primary.main' : 'background.paper',
    color: mode === currentMode ? 'primary.contrastText' : 'text.primary',
    borderRadius: 1.5,
    transition: 'all 0.2s ease-in-out',
    position: 'relative',
    overflow: 'visible',
    '&:hover': {
      transform: 'translateY(-1px)',
      boxShadow: 1,
    },
    '&:active': {
      transform: 'translateY(1px)',
    },
    '&::after':
      mode === currentMode
        ? {
            content: '""',
            position: 'absolute',
            bottom: -16,
            left: '50%',
            width: 2,
            height: 16,
            bgcolor: 'primary.main',
            transform: 'translateX(-50%)',
          }
        : {},
  })

  const descriptionStyles = {
    width: '95%',
    textAlign: 'center',
    color: 'text.secondary',
    p: 0.8,
    borderRadius: 1,
    borderColor: 'primary.main',
    borderWidth: 1,
    borderStyle: 'solid',
    backgroundColor: 'background.paper',
    wordBreak: 'break-word',
    hyphens: 'auto',
  }

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        containerType: 'inline-size',
      }}
    >
      <Stack
        direction="row"
        spacing={0.5}
        sx={{
          display: 'flex',
          justifyContent: 'center',
          py: 1,
          position: 'relative',
          zIndex: 2,
        }}
      >
        {CLASH_MODES.filter((mode) => !preview || mode !== 'adaptive').map(
          (mode) => (
            <ButtonBase
              key={mode}
              data-clash-mode={mode}
              title={t(MODE_META[mode].label)}
              aria-pressed={mode === currentMode}
              disabled={switching}
              onClick={() => onChangeMode(mode)}
              sx={buttonStyles(mode)}
            >
              {MODE_ICONS[mode]}
              <Typography
                variant="body2"
                sx={{
                  textTransform: 'capitalize',
                  fontWeight: mode === currentMode ? 600 : 400,
                }}
              >
                {t(MODE_META[mode].label)}
              </Typography>
            </ButtonBase>
          ),
        )}
      </Stack>

      {preview && (
        <Button
          startIcon={<RouteRounded />}
          onClick={() => setAdaptiveOpen(true)}
          sx={{ alignSelf: 'center' }}
        >
          {t('home.components.adaptiveRouting.title')}
        </Button>
      )}
      {adaptiveOpen && (
        <AdaptiveRoutingDialog
          open
          applying={switching}
          onClose={() => setAdaptiveOpen(false)}
          onApply={preview ? undefined : activate}
        />
      )}

      <Box
        sx={{
          width: '100%',
          my: 1,
          position: 'relative',
          display: 'flex',
          justifyContent: 'center',
          overflow: 'visible',
        }}
      >
        <Typography variant="caption" component="div" sx={descriptionStyles}>
          {modeDescription}
        </Typography>
      </Box>
    </Box>
  )
}
