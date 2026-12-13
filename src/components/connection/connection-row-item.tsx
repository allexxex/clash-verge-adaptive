import CloseRounded from '@mui/icons-material/CloseRounded'
import { IconButton } from '@mui/material'
import { useLockFn } from 'ahooks'
import { memo, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { closeConnection } from 'tauri-plugin-mihomo-api'

import { RelativeTime } from './connection-relative-time'
import {
  createConnectionRowView,
  getDecisionKey,
  type ConnectionRowView,
} from './connection-row-view'
import type { ConnectionRuleKind } from './connection-rule'

interface Props {
  row: ConnectionRowView
  closed: boolean
  onShowDetail: (id: string, preferredKind?: ConnectionRuleKind) => void
}

const tagStyle = {
  boxSizing: 'border-box',
  maxWidth: '100%',
  padding: '0 4px',
  border: '1px solid rgba(128,128,128,0.35)',
  borderRadius: 4,
  fontSize: 10,
  lineHeight: 1.375,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
} as const

const itemStyle = {
  boxSizing: 'border-box',
  minHeight: 56,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '6px 48px 6px 12px',
  borderBottom: '1px solid var(--divider-color)',
  position: 'relative',
  overflow: 'hidden',
} as const

const contentStyle = {
  minWidth: 0,
  textAlign: 'start',
  background: 'transparent',
  padding: 0,
  border: 0,
  font: 'inherit',
  color: 'inherit',
  flex: 1,
  cursor: 'pointer',
  userSelect: 'text',
} as const

const primaryStyle = {
  display: 'block',
  fontSize: 14,
  lineHeight: 1.4,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
} as const

const tagsStyle = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 4,
  marginTop: 4,
  overflow: 'hidden',
} as const

const actionStyle = {
  position: 'absolute',
  right: 8,
  top: '50%',
  transform: 'translateY(-50%)',
} as const

const ConnectionRowItem = memo(
  function ConnectionRowItem({ row, closed, onShowDetail }: Props) {
    const { t } = useTranslation()
    const onDelete = useLockFn(async () => closeConnection(row.id))
    const handleShowDetail = useCallback(
      (event: React.MouseEvent<HTMLButtonElement>) => {
        const process =
          event.target instanceof Element &&
          event.target.closest('[data-connection-field="process"]')
        onShowDetail(row.id, process ? 'process' : 'domain')
      },
      [onShowDetail, row.id],
    )
    const showTraffic = row.uploadSpeed >= 100 || row.downloadSpeed >= 100
    const decision = getDecisionKey(row.destinationDecision, row.searchableHost)

    return (
      <div style={itemStyle}>
        <button type="button" style={contentStyle} onClick={handleShowDetail}>
          <span style={primaryStyle}>{row.host}</span>
          <span style={tagsStyle}>
            <span style={tagStyle}>{row.network}</span>
            <span style={tagStyle}>{row.type}</span>
            {row.process && (
              <span style={tagStyle} data-connection-field="process">
                {row.process}
              </span>
            )}
            {row.chains && <span style={tagStyle}>{row.chains}</span>}
            {row.rule && (
              <span
                style={tagStyle}
                title={`${t('connections.components.fields.rule')} ${row.rule}`}
              >
                {row.rule}
              </span>
            )}
            {decision && <span style={tagStyle}>{t(decision)}</span>}
            <span style={tagStyle}>
              <RelativeTime start={row.time} />
            </span>
            {showTraffic && (
              <span style={tagStyle}>
                {row.uploadSpeedText} / {row.downloadSpeedText}
              </span>
            )}
          </span>
        </button>
        {!closed && (
          <IconButton
            size="small"
            color="inherit"
            onClick={onDelete}
            title={t('connections.components.actions.closeConnection')}
            aria-label={t('connections.components.actions.closeConnection')}
            sx={actionStyle}
          >
            <CloseRounded fontSize="small" />
          </IconButton>
        )}
      </div>
    )
  },
  (prev, next) =>
    prev.row === next.row &&
    prev.closed === next.closed &&
    prev.onShowDetail === next.onShowDetail,
)

export const VisibleConnectionRowItem = memo(function VisibleConnectionRowItem({
  connection,
  ...props
}: Omit<Props, 'row'> & { connection: IConnectionsItem }) {
  const row = useMemo(() => createConnectionRowView(connection), [connection])
  return <ConnectionRowItem row={row} {...props} />
})
