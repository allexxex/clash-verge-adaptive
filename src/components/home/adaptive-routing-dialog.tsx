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
  MenuItem,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material'
import { alpha } from '@mui/material/styles'
import { dump } from 'js-yaml'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  useAdaptiveSelection,
  useClashMode,
  useCoreVersion,
  useRuntimeConfig,
} from '@/hooks/use-clash'
import { useProfiles } from '@/hooks/use-profiles'
import { useVerge } from '@/hooks/use-verge'
import { useProxiesData } from '@/providers/app-data-context'
import { DEFAULT_DELAY_TIMEOUT } from '@/utils/delay'

import { type ProbeResult, probeNodes } from './adaptive-latency'
import { AdaptivePublisher } from './adaptive-publisher'
import {
  adaptiveExit,
  adaptiveNodes,
  adaptiveProbeConsent,
  buildAdaptiveTestConfig,
  probeCapability,
  validAdaptiveNetwork,
  validAdaptiveRetestMinutes,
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
    retestMinutes: number,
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
  const saved = useAdaptiveSelection(profile, Boolean(onApply))
  const { proxyView, isProxyViewPending, isProxyViewError } = useProxiesData()
  const { verge } = useVerge()
  const [results, setResults] = useState(() => new Map<string, ProbeResult>())
  const [testing, setTesting] = useState(false)
  const requestRef = useRef<AbortController | null>(null)
  useEffect(() => () => requestRef.current?.abort(), [])
  const measure = async (names: string[]) => {
    if (requestRef.current || !names.length) return
    const controller = new AbortController()
    requestRef.current = controller
    setTesting(true)
    try {
      await probeNodes(
        names,
        verge?.default_latency_test?.trim() ||
          'https://cp.cloudflare.com/generate_204',
        verge?.default_latency_timeout || DEFAULT_DELAY_TIMEOUT,
        controller.signal,
        (name, result) => {
          setResults((previous) => new Map(previous).set(name, result))
        },
      )
    } finally {
      requestRef.current = null
      if (!controller.signal.aborted) setTesting(false)
    }
  }
  const [query, setQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement>(null)
  const selectedButtonRef = useRef<HTMLButtonElement>(null)
  const clearSearch = () => {
    setQuery('')
    searchInputRef.current?.focus()
  }
  const locateCurrent = () => {
    setQuery('')
    requestAnimationFrame(() => {
      const button = selectedButtonRef.current
      button?.focus({ preventScroll: true })
      button?.scrollIntoView({ block: 'nearest' })
    })
  }
  const [confirm, setConfirm] = useState<{
    node: string
    protocol: string
  } | null>(null)
  const [draftPin, setDraftPin] = useState<boolean>()
  const [draftPersist, setDraftPersist] = useState<boolean>()
  const [draftNetwork, setDraftNetwork] = useState<string>()
  const [draftRetestMode, setDraftRetestMode] = useState<
    'permanent' | 'timed'
  >()
  const [draftRetestInput, setDraftRetestInput] = useState<string>()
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
  const preferences = saved.data?.profile === profile ? saved.data : undefined
  const preferencesLoaded =
    !onApply || saved.data === null || preferences !== undefined
  const pin =
    (current ? preferences?.pin : (draftPin ?? preferences?.pin)) ?? true
  const persist =
    (current ? preferences?.persist : (draftPersist ?? preferences?.persist)) ??
    true
  const network = draftNetwork ?? preferences?.network ?? ''
  const nextNetwork =
    draftNetwork === undefined ? (preferences?.network ?? '') : network.trim()
  const networkValid = validAdaptiveNetwork(network)
  const savedRetestMinutes = preferences?.retestMinutes ?? 0
  const retestMode =
    draftRetestMode ?? (savedRetestMinutes === 0 ? 'permanent' : 'timed')
  const retestInput = draftRetestInput ?? String(savedRetestMinutes || 10)
  const retestMinutes = retestMode === 'permanent' ? 0 : Number(retestInput)
  const retestValid =
    retestMode === 'permanent' ||
    (/^\d+$/.test(retestInput) &&
      retestMinutes > 0 &&
      validAdaptiveRetestMinutes(retestMinutes))
  const settingsValid = networkValid && retestValid
  const settingsChanged =
    nextNetwork !== (preferences?.network ?? '') ||
    retestMinutes !== savedRetestMinutes
  const busy =
    applying ||
    runtime.isFetching ||
    version.isFetching ||
    isProxyViewPending ||
    mode.isPending ||
    (Boolean(onApply) && (!preferencesLoaded || saved.isFetching))
  const failed =
    runtime.error ||
    version.error ||
    isProxyViewError ||
    (Boolean(onApply) && saved.error)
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
    probeConsent?: boolean,
  ) => {
    if (locked || row.issue || !config || !settingsValid) return
    const probe =
      probeConsent ?? adaptiveProbeConsent(row.node, row.protocol, preferences)
    if (onApply) {
      await onApply(
        profile,
        row.node,
        probe,
        nextPin,
        nextPersist,
        nextNetwork,
        retestMinutes,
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
        {onApply && <AdaptivePublisher />}
        {onApply && !preferencesLoaded ? (
          !saved.error && (
            <Alert severity="info" data-adaptive-settings-state="loading">
              {t('home.components.adaptiveRouting.settingsLoading')}
            </Alert>
          )
        ) : onApply ? (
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
            <Box
              sx={{
                display: 'flex',
                flexWrap: 'wrap',
                columnGap: 2,
                alignItems: 'baseline',
              }}
            >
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
                    disabled={locked || !settingsValid}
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
                    disabled={locked || !settingsValid}
                    data-adaptive-action="persist"
                    onChange={(_, checked) => {
                      if (current) void apply(current, pin, checked)
                      else setDraftPersist(checked)
                    }}
                  />
                }
                label={t('home.components.adaptiveRouting.persist')}
              />
            </Box>
            <Box
              component="details"
              sx={{
                fontSize: 13,
                mt: 1,
                '& summary': {
                  cursor: 'pointer',
                  color: 'text.secondary',
                  mb: 1,
                },
              }}
            >
              <summary>{t('home.components.adaptiveRouting.advanced')}</summary>
              <Typography variant="body2" color="text.secondary">
                {t('home.components.adaptiveRouting.persistDetails')}
              </Typography>
              {preferences?.persist === false && (
                <Alert severity="info" sx={{ mt: 1 }}>
                  {t('home.components.adaptiveRouting.persistSavedOff')}
                </Alert>
              )}
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ mt: 0.5 }}
              >
                {t('home.components.adaptiveRouting.proxyFailureDetails')}
              </Typography>
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ mt: 0.5 }}
              >
                {t('home.components.adaptiveRouting.forwardingFailureDetails')}
              </Typography>
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ mt: 0.5 }}
              >
                {t('home.components.adaptiveRouting.replayDetails')}
              </Typography>
              {!current && (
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
                </Stack>
              )}
            </Box>
            <Stack spacing={1} sx={{ mt: 1.5 }}>
              <TextField
                select
                size="small"
                label={t('home.components.adaptiveRouting.retest')}
                value={retestMode}
                disabled={locked}
                data-adaptive-action="retest-mode"
                onChange={(event) => {
                  if (
                    event.target.value === 'permanent' ||
                    event.target.value === 'timed'
                  ) {
                    setDraftRetestMode(event.target.value)
                  }
                }}
              >
                <MenuItem value="permanent">
                  {t('home.components.adaptiveRouting.retestPermanent')}
                </MenuItem>
                <MenuItem value="timed">
                  {t('home.components.adaptiveRouting.retestTimed')}
                </MenuItem>
              </TextField>
              {retestMode === 'timed' && (
                <TextField
                  size="small"
                  type="number"
                  value={retestInput}
                  disabled={locked}
                  error={!retestValid}
                  label={t('home.components.adaptiveRouting.retestMinutes')}
                  helperText={t(
                    retestValid
                      ? 'home.components.adaptiveRouting.retestExample'
                      : 'home.components.adaptiveRouting.retestInvalid',
                  )}
                  onChange={(event) => setDraftRetestInput(event.target.value)}
                  slotProps={{
                    htmlInput: {
                      min: 1,
                      max: 525600,
                      step: 1,
                      'data-adaptive-action': 'retest-minutes',
                    },
                  }}
                />
              )}
              <Typography variant="body2" color="text.secondary">
                {t(
                  retestMode === 'permanent'
                    ? 'home.components.adaptiveRouting.retestPermanentDetails'
                    : 'home.components.adaptiveRouting.retestTimedDetails',
                )}
              </Typography>
              {current && settingsChanged && (
                <>
                  <Typography variant="caption" color="text.secondary">
                    {t('home.components.adaptiveRouting.settingsDraft')}
                  </Typography>
                  <Button
                    variant="outlined"
                    disabled={locked || !settingsValid}
                    data-adaptive-action="save-settings"
                    onClick={() => void apply(current, pin)}
                    sx={{ alignSelf: 'flex-start' }}
                  >
                    {t('home.components.adaptiveRouting.saveSettings')}
                  </Button>
                </>
              )}
            </Stack>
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
        {!!profile && !failed && nodes.some((row) => !row.issue) && (
          <Stack
            direction="row"
            spacing={1}
            sx={{ alignItems: 'center', justifyContent: 'space-between' }}
          >
            <Typography variant="caption" color="text.secondary">
              {t('home.components.adaptiveRouting.latencyHelp')}
            </Typography>
            <Button
              size="small"
              variant="outlined"
              sx={{ whiteSpace: 'nowrap' }}
              data-adaptive-action="test-all"
              disabled={locked || testing}
              onClick={() =>
                void measure(
                  nodes.filter((row) => !row.issue).map((row) => row.node),
                )
              }
            >
              {t(
                testing
                  ? 'home.components.adaptiveRouting.testing'
                  : 'home.components.adaptiveRouting.testAll',
              )}
            </Button>
          </Stack>
        )}
        <TextField
          size="small"
          fullWidth
          inputRef={searchInputRef}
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
              const result = results.get(row.node)
              const label =
                result?.state === 'measured'
                  ? result.delay + ' ms'
                  : t(
                      `home.components.adaptiveRouting.${result?.state ?? 'untested'}`,
                    )
              return (
                <Box
                  key={row.node}
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    bgcolor: 'background.paper',
                    borderRadius: 1.5,
                    minWidth: 0,
                  }}
                >
                  <ButtonBase
                    ref={selected ? selectedButtonRef : undefined}
                    data-adaptive-node={row.node}
                    aria-pressed={selected}
                    disabled={locked || !settingsValid}
                    title={row.node}
                    onClick={() => choose(row)}
                    sx={{
                      flex: 1,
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
                        <Chip
                          size="small"
                          variant="outlined"
                          label={row.label}
                        />
                        {row.record?.udp && (
                          <Chip size="small" variant="outlined" label="UDP" />
                        )}
                      </Box>
                    </Box>
                    {selected && (
                      <CheckCircleRounded color="primary" fontSize="small" />
                    )}
                  </ButtonBase>
                  <Button
                    size="small"
                    data-adaptive-action="test-node"
                    aria-label={t('home.components.adaptiveRouting.testNode', {
                      name: row.node,
                    })}
                    title={t('home.components.adaptiveRouting.testNode', {
                      name: row.node,
                    })}
                    color={
                      result?.state === 'measured'
                        ? 'success'
                        : result?.state === 'error' ||
                            result?.state === 'timeout'
                          ? 'error'
                          : 'primary'
                    }
                    disabled={locked || testing}
                    onClick={() => void measure([row.node])}
                    sx={{
                      minWidth: 76,
                      whiteSpace: 'nowrap',
                      textTransform: 'none',
                    }}
                  >
                    <span aria-live="polite">{label}</span>
                  </Button>
                </Box>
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
            disabled={locked || !pending || !settingsValid}
            onClick={() => {
              if (!pending) return
              setConfirm(null)
              void apply(pending, pin, persist, true)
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
