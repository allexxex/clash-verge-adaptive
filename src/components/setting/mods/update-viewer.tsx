import { Alert, alpha, Box, Button, LinearProgress } from '@mui/material'
import { useLockFn } from 'ahooks'
import { lazy, Suspense, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Options as ReactMarkdownOptions } from 'react-markdown'

import { BaseDialog } from '@/components/base'
import { useManualUpdateCheck } from '@/hooks/use-update'
import type { DownloadEvent } from '@/services/bindings'
import {
  cancelUpdateDownload,
  downloadAppUpdate,
  installUpdate,
  restartApp,
} from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import { ADAPTIVE_RELEASES } from '@/services/update'
import { openExternalUrl } from '@/utils/open-external-url'

type MarkdownNode = {
  type: string
  value?: string
  children?: MarkdownNode[]
  data?: {
    hProperties?: Record<string, unknown>
  }
}

const GITHUB_ALERTS = {
  note: {
    labelKey: 'settings.modals.update.alerts.note',
    color: '#0969da',
  },
  tip: {
    labelKey: 'settings.modals.update.alerts.tip',
    color: '#1a7f37',
  },
  important: {
    labelKey: 'settings.modals.update.alerts.important',
    color: '#8250df',
  },
  warning: {
    labelKey: 'settings.modals.update.alerts.warning',
    color: '#9a6700',
  },
  caution: {
    labelKey: 'settings.modals.update.alerts.caution',
    color: '#cf222e',
  },
} as const

type GitHubAlertType = keyof typeof GITHUB_ALERTS

const GITHUB_ALERT_PATTERN =
  /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][\t ]*\n?/i
const GITHUB_ALERT_CLASS_PATTERN =
  /markdown-alert-(note|tip|important|warning|caution)/
const UPDATE_MARKDOWN_ID_PREFIX = 'update-markdown-'

const shouldShowReleaseNotes = (language: string) => language === 'zh'

const LazyReactMarkdown = lazy(async () => {
  const [
    { default: ReactMarkdown },
    { default: rehypeRaw },
    { default: rehypeSanitize, defaultSchema },
  ] = await Promise.all([
    import('react-markdown'),
    import('rehype-raw'),
    import('rehype-sanitize'),
  ])

  const sanitizeSchema = {
    ...defaultSchema,
    clobberPrefix: UPDATE_MARKDOWN_ID_PREFIX,
    attributes: {
      ...defaultSchema.attributes,
      blockquote: [
        ...(defaultSchema.attributes?.blockquote ?? []),
        [
          'className',
          'markdown-alert',
          ...Object.keys(GITHUB_ALERTS).map((type) => `markdown-alert-${type}`),
        ],
      ],
      p: [
        ...(defaultSchema.attributes?.p ?? []),
        ['className', 'markdown-alert-title'],
      ],
    },
  }

  return {
    default: (props: ReactMarkdownOptions) => (
      <ReactMarkdown
        {...props}
        rehypePlugins={[rehypeRaw, [rehypeSanitize, sanitizeSchema]]}
      />
    ),
  }
})

const getAlertTypeFromClassName = (
  className: unknown,
): GitHubAlertType | null => {
  const value = Array.isArray(className)
    ? className.join(' ')
    : typeof className === 'string'
      ? className
      : ''
  const match = value.match(GITHUB_ALERT_CLASS_PATTERN)
  return match?.[1] as GitHubAlertType | null
}

const openReleases = () => {
  void openExternalUrl(ADAPTIVE_RELEASES).catch(showNotice.error)
}

// Renderer map is static; a per-render identity would remount every link and
// blockquote subtree while download progress re-renders the dialog.
const MARKDOWN_COMPONENTS: ReactMarkdownOptions['components'] = {
  img: () => null,
  a: ({ href, children }) =>
    href?.startsWith('#') ? (
      <a href={`#${UPDATE_MARKDOWN_ID_PREFIX}${href.slice(1)}`}>{children}</a>
    ) : (
      <>{children}</>
    ),
  blockquote: ({ className, children }) => {
    const alertType = getAlertTypeFromClassName(className)

    if (!alertType) {
      return <blockquote className={className}>{children}</blockquote>
    }

    return (
      <Box
        component="blockquote"
        className={className}
        sx={(theme) => {
          const color = GITHUB_ALERTS[alertType].color
          return {
            m: '12px 0 18px',
            px: 2,
            py: 1,
            borderLeft: `4px solid ${color}`,
            borderRadius: 1,
            bgcolor: alpha(color, theme.palette.mode === 'dark' ? 0.16 : 0.08),
            '& p': {
              my: 0.75,
            },
            '& .markdown-alert-title': {
              display: 'flex',
              alignItems: 'center',
              gap: 0.75,
              fontWeight: 700,
              lineHeight: 1.4,
            },
          }
        }}
      >
        {children}
      </Box>
    )
  },
}

const findFirstTextNode = (node: MarkdownNode): MarkdownNode | null => {
  if (node.type === 'text') return node
  for (const child of node.children ?? []) {
    const result = findFirstTextNode(child)
    if (result) return result
  }
  return null
}

const remarkGitHubAlerts = (labels: Record<GitHubAlertType, string>) => {
  const visit = (node: MarkdownNode) => {
    for (const child of node.children ?? []) {
      visit(child)
    }

    if (node.type !== 'blockquote') return

    const firstTextNode = findFirstTextNode(node)
    const match = firstTextNode?.value?.match(GITHUB_ALERT_PATTERN)
    if (!firstTextNode?.value || !match) return

    const alertType = match[1].toLowerCase() as GitHubAlertType
    firstTextNode.value = firstTextNode.value
      .replace(GITHUB_ALERT_PATTERN, '')
      .replace(/^\n+/, '')

    node.data = {
      ...(node.data ?? {}),
      hProperties: {
        ...(node.data?.hProperties ?? {}),
        className: ['markdown-alert', `markdown-alert-${alertType}`],
      },
    }

    node.children?.unshift({
      type: 'paragraph',
      data: {
        hProperties: {
          className: 'markdown-alert-title',
        },
      },
      children: [
        {
          type: 'text',
          value: labels[alertType],
        },
      ],
    })
  }

  return visit
}

type Phase = 'idle' | 'downloading' | 'ready' | 'installing' | 'failed'

export function UpdateViewer({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation()
  const {
    data: updateInfo,
    isFetching,
    error,
    refetch,
  } = useManualUpdateCheck()
  const [phase, setPhase] = useState<Phase>('idle')
  const [cancelling, setCancelling] = useState(false)
  const [download, setDownload] = useState({ downloaded: 0, total: 0 })
  const { downloaded, total } = download
  const progress = total <= 0 ? 0 : Math.min((downloaded / total) * 100, 100)
  const ready = phase === 'ready'
  const installing = phase === 'installing'
  const busy = phase === 'downloading' || installing || cancelling
  const failed = Boolean(error) || phase === 'failed'
  const manual = Boolean(updateInfo?.manualUrl)

  const githubAlertLabels = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(GITHUB_ALERTS).map(([type, alert]) => [
          type,
          t(alert.labelKey),
        ]),
      ) as Record<GitHubAlertType, string>,
    [t],
  )
  const remarkPlugins = useMemo(
    () => [() => remarkGitHubAlerts(githubAlertLabels)],
    [githubAlertLabels],
  )

  const activeLanguage = i18n.resolvedLanguage ?? i18n.language
  const markdownContent = useMemo(() => {
    if (!updateInfo?.body) {
      return t('settings.modals.update.messages.available')
    }
    if (!shouldShowReleaseNotes(activeLanguage)) {
      return t('settings.modals.update.messages.available')
    }
    return updateInfo?.body
  }, [activeLanguage, t, updateInfo])

  const onUpdate = useLockFn(async () => {
    if (busy || isFetching) return
    if (failed) {
      setPhase('idle')
      await refetch()
      return
    }
    if (!updateInfo || manual) return
    const onDownloadEvent = (event: DownloadEvent) => {
      if (event.event === 'Started') {
        setDownload({ downloaded: 0, total: event.data.contentLength ?? 0 })
      } else if (event.event === 'Progress') {
        setDownload((prev) => ({
          ...prev,
          downloaded: prev.downloaded + event.data.chunkLength,
        }))
      }
    }

    try {
      setPhase(ready ? 'installing' : 'downloading')
      setDownload({ downloaded: 0, total: 0 })
      const action = ready ? installUpdate : downloadAppUpdate
      const result = await mutate(
        () => action(updateInfo.version, onDownloadEvent),
        {
          id: 'app-update',
          errorNotice: false,
        },
      )
      if (result.ok && result.value === 'downloaded') {
        setPhase('ready')
      } else if (result.ok && result.value === 'installed') {
        await mutate(restartApp, { id: 'restart-app', errorNotice: false })
        onClose()
      } else {
        setPhase('idle')
        if (result.ok && result.value === 'update_changed') await refetch()
      }
    } catch {
      setPhase('failed')
    }
  })

  const onCancel = useLockFn(async () => {
    if (installing || cancelling) return
    if (phase === 'downloading' || ready) {
      setCancelling(true)
      try {
        await mutate(cancelUpdateDownload, {
          id: 'cancel-update-download',
          errorNotice: false,
        })
      } catch (error) {
        setCancelling(false)
        showNotice.error(error)
        return
      }
    }
    onClose()
  })

  if (isFetching || failed || !updateInfo) {
    return (
      <BaseDialog
        open
        title={t('settings.components.verge.advanced.fields.checkUpdates')}
        contentSx={{ width: 440, maxWidth: 'calc(100vw - 56px)' }}
        okBtn={t('shared.actions.retry')}
        disableOk={!failed || isFetching}
        cancelBtn={t('shared.actions.close')}
        onCancel={onCancel}
        onClose={onCancel}
        onOk={onUpdate}
      >
        {isFetching ? (
          <LinearProgress />
        ) : failed ? (
          <Alert severity="warning">
            {t('settings.modals.update.messages.failed')}
          </Alert>
        ) : (
          t('settings.components.verge.advanced.notifications.latestVersion')
        )}
        <Box sx={{ mt: 1 }}>
          <Button onClick={openReleases}>
            {t('settings.modals.update.actions.goToRelease')}
          </Button>
        </Box>
      </BaseDialog>
    )
  }

  return (
    <BaseDialog
      open
      title={
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 1,
          }}
        >
          {t('settings.modals.update.title', { version: updateInfo.version })}
          <Button variant="outlined" size="small" onClick={openReleases}>
            {t('settings.modals.update.actions.goToRelease')}
          </Button>
        </Box>
      }
      contentSx={{
        width: { xs: 'calc(100vw - 56px)', sm: 560 },
        maxWidth: 'calc(100vw - 56px)',
        height: 'min(64vh, 680px)',
        display: 'flex',
        flexDirection: 'column',
        pb: 1,
      }}
      okBtn={
        ready || installing
          ? t('settings.modals.update.actions.install')
          : t('settings.modals.update.actions.update')
      }
      loading={busy}
      disableOk={manual}
      cancelBtn={
        manual ? t('shared.actions.close') : t('shared.actions.cancel')
      }
      disableCancel={installing || cancelling}
      onClose={onCancel}
      onCancel={onCancel}
      onOk={onUpdate}
    >
      {manual && (
        <Alert severity="info">
          {t('settings.modals.update.messages.manual')}
        </Alert>
      )}
      {ready && (
        <Alert severity="success">
          {t('settings.modals.update.messages.verified')}
        </Alert>
      )}
      <Box
        sx={{
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          pr: 1.5,
          mr: -1,
          fontSize: 14,
          lineHeight: 1.65,
          color: 'text.primary',
          overflowWrap: 'break-word',
          '& > :first-child': {
            mt: 0,
          },
          '& > :last-child': {
            mb: 0,
          },
          '& h1': {
            mt: 0,
            mb: 1.5,
            fontSize: 24,
            lineHeight: 1.25,
          },
          '& h2': {
            mt: 2.25,
            mb: 1,
            fontSize: 19,
            lineHeight: 1.3,
          },
          '& h3': {
            mt: 2,
            mb: 0.75,
            fontSize: 16,
            lineHeight: 1.35,
          },
          '& h4, & h5, & h6': {
            mt: 1.5,
            mb: 0.75,
            fontSize: 14,
            lineHeight: 1.4,
          },
          '& p': {
            my: 1,
          },
          '& ul, & ol': {
            my: 1,
            pl: 2.75,
          },
          '& li': {
            my: 0.35,
            pl: 0.25,
          },
          '& a': {
            color: 'primary.main',
            overflowWrap: 'anywhere',
          },
          '& strong': {
            fontWeight: 700,
          },
          '& code': {
            px: 0.5,
            py: 0.125,
            borderRadius: 0.5,
            bgcolor: 'action.hover',
            fontSize: '0.92em',
          },
          '& pre': {
            my: 1.5,
            p: 1.5,
            overflow: 'auto',
            borderRadius: 1,
            bgcolor: 'action.hover',
          },
          '& pre code': {
            p: 0,
            bgcolor: 'transparent',
            fontSize: '0.9em',
          },
          '& table': {
            display: 'block',
            width: '100%',
            my: 1.5,
            overflowX: 'auto',
            borderCollapse: 'collapse',
          },
          '& th, & td': {
            px: 1,
            py: 0.75,
            border: '1px solid',
            borderColor: 'divider',
            verticalAlign: 'top',
          },
          '& th': {
            bgcolor: 'action.hover',
            fontWeight: 700,
          },
          '& hr': {
            my: 2,
            border: 0,
            borderTop: '1px solid',
            borderColor: 'divider',
          },
          '& img': {
            maxWidth: '100%',
            height: 'auto',
            borderRadius: 1,
          },
          '& blockquote:not(.markdown-alert)': {
            m: '12px 0 18px',
            pl: 2,
            color: 'text.secondary',
            borderLeft: '4px solid',
            borderColor: 'divider',
          },
        }}
      >
        <Suspense fallback={<LinearProgress />}>
          <LazyReactMarkdown
            remarkPlugins={remarkPlugins}
            components={MARKDOWN_COMPONENTS}
          >
            {markdownContent}
          </LazyReactMarkdown>
        </Suspense>
      </Box>
      {busy && (
        <LinearProgress
          variant={total > 0 && !installing ? 'determinate' : 'indeterminate'}
          value={progress}
          sx={{ mt: 1 }}
        />
      )}
    </BaseDialog>
  )
}
