import CheckCircleRounded from '@mui/icons-material/CheckCircleRounded'
import CloseRounded from '@mui/icons-material/CloseRounded'
import MyLocationRounded from '@mui/icons-material/MyLocationRounded'
import RouteRounded from '@mui/icons-material/RouteRounded'
import SearchRounded from '@mui/icons-material/SearchRounded'
import {
  Alert,
  Box,
  Button,
  ButtonBase,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  IconButton,
  InputAdornment,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material'
import { alpha } from '@mui/material/styles'
import { dump } from 'js-yaml'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  useAdaptiveSelection,
  useClashMode,
  useCoreVersion,
  useRuntimeConfig,
} from '@/hooks/use-clash'
import { useProfiles } from '@/hooks/use-profiles'
import { useProxiesData } from '@/providers/app-data-context'

import {
  adaptiveExit,
  adaptiveNodes,
  buildAdaptiveTestConfig,
  probeCapability,
  validAdaptiveNetwork,
} from './adaptive-routing'

interface PickerProps {
  applying: boolean
  inline?: boolean
  onClose?: () => void
  onApply?: (
    profile: string,
    node: string,
    probe: boolean,
    pin: boolean,
    persist: boolean,
    network: string,
  ) => Promise<void>
}

type Choice = ReturnType<typeof adaptiveNodes>[number]

function NodeList({
  profile,
  applying,
  inline,
  onClose,
  onApply,
}: PickerProps & { profile: string }) {
  const { t } = useTranslation()
  const mode = useClashMode()
  const runtime = useRuntimeConfig()
  const version = useCoreVersion()
  const active = Boolean(onApply) && mode.data === 'adaptive'
  const saved = useAdaptiveSelection(active)
  const { proxyView, isProxyViewPending, isProxyViewError } = useProxiesData()
  const [query, setQuery] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  const selectedButton = useRef<HTMLButtonElement>(null)
  const clearSearch = () => {
    setQuery('')
    searchInput.current?.focus()
  }
  const locateCurrent = () => {
    setQuery('')
    requestAnimationFrame(() => {
      const button = selectedButton.current
      button?.focus({ preventScroll: true })
      button?.scrollIntoView({ block: 'nearest' })
    })
  }
  const [confirm, setConfirm] = useState<{
    node: string
    protocol: string
  } | null>(null)
  const [draftPin, setDraftPin] = useState(true)
  const [draftPersist, setDraftPersist] = useState(false)
  const [draftNetwork, setDraftNetwork] = useState<string>()
  const config = runtime.data as Record<string, unknown> | null | undefined
  const nodes = useMemo(
    () => adaptiveNodes(config, proxyView, version.data),
    [config, proxyView, version.data],
  )
  const exit =
    active &&
    saved.data?.profile === profile &&
    saved.data.node === adaptiveExit(runtime.data)
      ? saved.data.node
      : undefined
  const current = nodes.find((n) => n.node === exit && !n.issue)
  const pin = current ? (saved.data?.pin ?? true) : draftPin
  const persist = current ? (saved.data?.persist ?? false) : draftPersist
  const network = draftNetwork ?? (current ? saved.data?.network : '') ?? ''
  const networkValid = validAdaptiveNetwork(network)
  const busy =
    applying ||
    runtime.isFetching ||
    version.isFetching ||
    isProxyViewPending ||
    mode.isPending ||
    (active && saved.isFetching)
  const failed =
    runtime.error ||
    version.error ||
    isProxyViewError ||
    (active && saved.error)
  const needle = query.trim().toLowerCase()
  const matches = (row: Choice) =>
    !needle ||
    row.node.toLowerCase().includes(needle) ||
    Boolean(row.label?.toLowerCase().includes(needle))
  const usable = nodes.filter((row) => !row.issue && matches(row))
  const blocked = nodes.filter((row) => row.issue && matches(row))
  const pending =
    confirm &&
    nodes.find(
      (row) =>
        !row.issue &&
        row.node === confirm.node &&
        row.protocol === confirm.protocol,
    )
  const locked = busy || Boolean(failed) || !profile

  const apply = async (
    row: Choice,
    nextPin: boolean,
    nextPersist = persist,
  ) => {
    if (locked || row.issue || !config || !networkValid) return
    const probe = Boolean(probeCapability(row.protocol))
    if (onApply) {
      await onApply(
        profile,
        row.node,
        probe,
        nextPin,
        nextPersist,
        network.trim(),
      )
    } else {
      const snapshot = buildAdaptiveTestConfig(config, proxyView, row.node, {
        version: version.data,
        allowTlsProbe: probe,
      })
      const blob = new Blob([dump(snapshot, { lineWidth: -1 })], {
        type: 'application/yaml',
      })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'adaptive-test.yaml'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
  }
  const choose = (row: Choice) => {
    if (locked || row.issue || row.node === exit) return
    if (
      row.protocol &&
      probeCapability(row.protocol) &&
      !probeCapability(current?.protocol)
    ) {
      setConfirm({ node: row.node, protocol: row.protocol })
      return
    }
    void apply(row, pin)
  }
  const ordinary =
    mode.data === 'global' || mode.data === 'direct' ? mode.data : 'rule'
  return (
    <Box
      data-adaptive-picker={inline ? 'page' : 'dialog'}
      sx={{
        height: inline ? '100%' : 'auto',
        overflowY: inline ? 'auto' : 'visible',
        boxSizing: 'border-box',
        px: inline ? 1.5 : 0,
        pt: 0.5,
        pb: 2,
        containerType: 'inline-size',
      }}
    >
      <Stack spacing={1.5}>
        {onApply ? (
          <Box
            sx={{
              borderRadius: 2,
              bgcolor: 'background.paper',
              px: 1.75,
              py: 1.25,
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25 }}>
              <RouteRounded color="primary" />
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography
                  variant="body2"
                  sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}
                  data-adaptive-current={current?.node}
                >
                  {current
                    ? t('home.components.adaptiveRouting.candidates', {
                        node: current.node,
                      })
                    : active
                      ? t('home.components.adaptiveRouting.none')
                      : t('home.components.adaptiveRouting.selectToEnable', {
                          mode: t(
                            `home.components.clashMode.labels.${ordinary}`,
                          ),
                        })}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {t('home.components.adaptiveRouting.live')}
                </Typography>
              </Box>
              {inline && onClose && (
                <Button
                  size="small"
                  onClick={onClose}
                  data-adaptive-action="cancel"
                  disabled={applying}
                >
                  {t('home.components.adaptiveRouting.cancel')}
                </Button>
              )}
            </Box>
            <FormControlLabel
              sx={{
                mt: 0.75,
                ml: -0.75,
                mr: 0,
                gap: 0.5,
                '& .MuiTypography-root': { fontSize: 13 },
              }}
              control={
                <Switch
                  size="small"
                  checked={pin}
                  disabled={locked}
                  data-adaptive-action="pin"
                  onChange={(_, checked) => {
                    if (current) void apply(current, checked)
                    else setDraftPin(checked)
                  }}
                />
              }
              label={t('home.components.adaptiveRouting.pin')}
            />
            <FormControlLabel
              sx={{
                ml: -0.75,
                mr: 0,
                '& .MuiTypography-root': { fontSize: 13 },
              }}
              control={
                <Switch
                  size="small"
                  checked={persist}
                  disabled={locked || !networkValid}
                  data-adaptive-action="persist"
                  onChange={(_, checked) => {
                    if (current) void apply(current, pin, checked)
                    else setDraftPersist(checked)
                  }}
                />
              }
              label={t('home.components.adaptiveRouting.persist')}
            />
            <Typography variant="body2" color="text.secondary">
              {t('home.components.adaptiveRouting.persistDetails')}
            </Typography>
            {persist && !current && (
              <Alert severity="info" sx={{ mt: 1 }}>
                {t('home.components.adaptiveRouting.persistDraft')}
              </Alert>
            )}
            {persist && (
              <Stack spacing={1} sx={{ mt: 1 }}>
                <TextField
                  size="small"
                  fullWidth
                  value={network}
                  disabled={locked}
                  error={!networkValid}
                  autoComplete="off"
                  label={t('home.components.adaptiveRouting.network')}
                  placeholder={t(
                    'home.components.adaptiveRouting.networkAutomatic',
                  )}
                  helperText={t(
                    networkValid
                      ? 'home.components.adaptiveRouting.networkDetails'
                      : 'home.components.adaptiveRouting.networkInvalid',
                  )}
                  onChange={(event) => setDraftNetwork(event.target.value)}
                  slotProps={{
                    htmlInput: { 'data-adaptive-action': 'network' },
                  }}
                />
                {current && network.trim() !== saved.data?.network && (
                  <Button
                    variant="outlined"
                    disabled={locked || !networkValid}
                    data-adaptive-action="save-network"
                    onClick={() => void apply(current, pin)}
                    sx={{ alignSelf: 'flex-start' }}
                  >
                    {t('home.components.adaptiveRouting.saveNetwork')}
                  </Button>
                )}
              </Stack>
            )}
          </Box>
        ) : (
          <Alert severity="info">
            {t('home.components.adaptiveRouting.exportOnly')}
          </Alert>
        )}
        {failed ? (
          <Alert severity="error">
            {t('home.components.clashMode.errors.communication')}
          </Alert>
        ) : (
          active &&
          !busy &&
          !current && (
            <Alert severity="warning">
              {t('home.components.adaptiveRouting.unavailable')}
            </Alert>
          )
        )}
        <TextField
          size="small"
          fullWidth
          inputRef={searchInput}
          value={query}
          autoComplete="off"
          placeholder={t('home.components.adaptiveRouting.search')}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (
              query &&
              event.key === 'Escape' &&
              !event.nativeEvent.isComposing
            ) {
              event.stopPropagation()
              clearSearch()
            }
          }}
          slotProps={{
            htmlInput: {
              'aria-label': t('home.components.adaptiveRouting.search'),
            },
            input: {
              sx: { bgcolor: 'background.paper' },
              startAdornment: (
                <InputAdornment position="start">
                  <SearchRounded fontSize="small" />
                </InputAdornment>
              ),
              endAdornment: (
                <InputAdornment position="end" sx={{ gap: 0.5 }}>
                  {query ? (
                    <IconButton
                      data-adaptive-action="clear"
                      aria-label={t('home.components.adaptiveRouting.clear')}
                      title={t('home.components.adaptiveRouting.clear')}
                      onClick={clearSearch}
                      size="small"
                    >
                      <CloseRounded fontSize="small" />
                    </IconButton>
                  ) : (
                    <Typography variant="caption" color="text.secondary">
                      {t('home.components.adaptiveRouting.available', {
                        total: usable.length,
                      })}
                    </Typography>
                  )}
                  {current && (
                    <IconButton
                      data-adaptive-action="locate"
                      aria-label={t('home.components.adaptiveRouting.locate')}
                      title={t('home.components.adaptiveRouting.locate')}
                      disabled={locked}
                      onClick={locateCurrent}
                      size="small"
                      edge="end"
                    >
                      <MyLocationRounded fontSize="small" />
                    </IconButton>
                  )}
                </InputAdornment>
              ),
            },
          }}
        />
        {!failed &&
          (!profile ||
            !nodes.length ||
            (!usable.length && !blocked.length)) && (
            <Alert severity="info">
              {busy
                ? t('home.components.adaptiveRouting.loading')
                : !profile || !nodes.length
                  ? t('home.components.adaptiveRouting.empty')
                  : t('home.components.adaptiveRouting.noMatches')}
            </Alert>
          )}
        {!!usable.length && profile && !failed && (
          <Box
            sx={{
              display: 'grid',
              gap: 1,
              gridTemplateColumns:
                'repeat(auto-fill, minmax(min(100%, 260px), 1fr))',
            }}
          >
            {usable.map((row) => {
              const selected = row.node === current?.node
              const delay = row.record?.history?.at(-1)?.delay
              return (
                <ButtonBase
                  key={row.node}
                  ref={selected ? selectedButton : undefined}
                  data-adaptive-node={row.node}
                  aria-pressed={selected}
                  disabled={locked || !networkValid}
                  title={row.node}
                  onClick={() => choose(row)}
                  sx={{
                    textAlign: 'start',
                    justifyContent: 'space-between',
                    minWidth: 0,
                    borderRadius: 1.5,
                    gap: 1,
                    px: 1.5,
                    py: 1,
                    minHeight: 62,
                    borderInlineStart: '3px solid',
                    borderColor: selected ? 'primary.main' : 'transparent',
                    bgcolor: (theme) =>
                      selected
                        ? alpha(
                            theme.palette.primary.main,
                            theme.palette.mode === 'light' ? 0.15 : 0.35,
                          )
                        : theme.palette.background.paper,
                    '&:hover': {
                      bgcolor: (theme) =>
                        alpha(
                          theme.palette.primary.main,
                          selected ? 0.22 : 0.08,
                        ),
                    },
                    '&.Mui-focusVisible': {
                      outline: '2px solid',
                      outlineColor: 'primary.main',
                    },
                  }}
                >
                  <Box sx={{ minWidth: 0 }}>
                    <Typography variant="body2" noWrap>
                      {row.node}
                    </Typography>
                    <Box
                      sx={{
                        display: 'flex',
                        gap: 0.5,
                        flexWrap: 'wrap',
                        mt: 0.5,
                        '& .MuiChip-root': { height: 18, fontSize: 11 },
                      }}
                    >
                      <Chip size="small" variant="outlined" label={row.label} />
                      {row.record?.udp && (
                        <Chip size="small" variant="outlined" label="UDP" />
                      )}
                      {Boolean(delay && delay > 0) && (
                        <Typography variant="caption" color="text.secondary">
                          {delay} ms
                        </Typography>
                      )}
                    </Box>
                  </Box>
                  {selected && (
                    <CheckCircleRounded color="primary" fontSize="small" />
                  )}
                </ButtonBase>
              )
            })}
          </Box>
        )}
        {!failed && !!blocked.length && !!profile && (
          <Box
            component="details"
            data-adaptive-unavailable=""
            open={!usable.length}
            sx={{
              color: 'text.secondary',
              fontSize: 13,
              '& summary': { cursor: 'pointer', py: 0.5 },
            }}
          >
            <summary>
              {t('home.components.adaptiveRouting.blocked', {
                total: blocked.length,
              })}
            </summary>
            {blocked.map((row) => (
              <Box key={row.node} sx={{ py: 1, overflowWrap: 'anywhere' }}>
                <Typography variant="body2" color="text.primary">
                  {row.node} · {row.label}
                </Typography>
                {row.issue &&
                  t(`home.components.adaptiveRouting.issues.${row.issue}`)}
              </Box>
            ))}
          </Box>
        )}
        {!onApply && (
          <Typography variant="body2" color="text.secondary">
            {t('home.components.adaptiveRouting.snapshot')}
          </Typography>
        )}
      </Stack>
      <Dialog
        open={Boolean(confirm)}
        onClose={() => setConfirm(null)}
        aria-labelledby="adaptive-probe-title"
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle id="adaptive-probe-title">
          {t('home.components.adaptiveRouting.probeOptIn')}
        </DialogTitle>
        <DialogContent>
          <Typography
            variant="subtitle2"
            sx={{ mb: 1, overflowWrap: 'anywhere' }}
          >
            {confirm?.node}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {t('home.components.adaptiveRouting.probeDetails')}
          </Typography>
          {!pending && (
            <Alert severity="warning">
              {t('home.components.adaptiveRouting.issues.missingDefinition')}
            </Alert>
          )}
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button
            data-adaptive-action="decline"
            onClick={() => setConfirm(null)}
          >
            {t('home.components.adaptiveRouting.cancel')}
          </Button>
          <Button
            data-adaptive-action={onApply ? 'enable' : 'export'}
            variant="contained"
            disabled={locked || !pending || !networkValid}
            onClick={() => {
              if (!pending) return
              setConfirm(null)
              void apply(pending, pin)
            }}
          >
            {!onApply
              ? t('home.components.adaptiveRouting.export')
              : active
                ? t('home.components.adaptiveRouting.switch')
                : t('home.components.adaptiveRouting.enable')}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}

export function AdaptiveNodePicker(props: PickerProps) {
  const { current } = useProfiles()
  const profile = current?.uid ?? ''
  return <NodeList key={profile} profile={profile} {...props} />
}

export function AdaptiveRoutingDialog({
  open,
  onClose,
  applying,
  onApply,
}: PickerProps & { open: boolean; onClose: () => void }) {
  const { t } = useTranslation()
  return (
    <Dialog
      open={open}
      onClose={applying ? undefined : onClose}
      fullWidth
      maxWidth="sm"
      aria-labelledby="adaptive-title"
      slotProps={{
        paper: {
          sx: {
            m: 2,
            width: 'calc(100% - 32px)',
            maxHeight: 'calc(100% - 32px)',
          },
        },
      }}
    >
      <DialogTitle id="adaptive-title">
        {t('home.components.adaptiveRouting.nodes')}
      </DialogTitle>
      <DialogContent>
        <AdaptiveNodePicker applying={applying} onApply={onApply} />
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button
          data-adaptive-action="cancel"
          disabled={applying}
          onClick={onClose}
        >
          {t('home.components.adaptiveRouting.close')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
