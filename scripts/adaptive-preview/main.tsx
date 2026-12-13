import {
  Alert,
  Box,
  CssBaseline,
  FormControl,
  InputLabel,
  MenuItem,
  Paper,
  Select,
  Stack,
  ThemeProvider,
  Typography,
  createTheme,
} from '@mui/material'
import dayjs from 'dayjs'
import 'dayjs/locale/zh-cn'
import relativeTime from 'dayjs/plugin/relativeTime'
import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { SWRConfig } from 'swr'

import { VisibleConnectionRowItem } from '../../src/components/connection/connection-row-item'
import { ClashModeCard } from '../../src/components/home/clash-mode-card'
import { initializeLanguage } from '../../src/services/i18n'

import {
  changePreviewState,
  type LabSnapshot,
  previewNodes,
  usePreviewState,
} from './state'

const connections: IConnectionsItem[] = [
  {
    id: 'preview-tls-probe',
    metadata: {
      network: 'tcp',
      type: 'HTTP',
      host: 'probe.example.test',
      sourceIP: '127.0.0.1',
      sourcePort: '40003',
      destinationPort: '443',
    },
    upload: 0,
    download: 0,
    start: new Date().toISOString(),
    chains: ['SG 03', 'VERGE-ADAPTIVE-TEST'],
    rule: 'Match',
    rulePayload: '',
    destinationDecision: 'tls-probe',
  },
  {
    id: 'preview-domain-rule',
    metadata: {
      network: 'tcp',
      type: 'HTTP',
      host: 'ws.chatgpt.com',
      sourceIP: '127.0.0.1',
      sourcePort: '40001',
      destinationPort: '443',
    },
    upload: 0,
    download: 0,
    start: new Date().toISOString(),
    chains: ['SG 03', '手选出口'],
    rule: 'DomainSuffix',
    rulePayload: 'chatgpt.com',
  },
  {
    id: 'preview-direct-rule',
    metadata: {
      network: 'tcp',
      type: 'HTTP',
      host: 'mainland.example.test',
      sourceIP: '127.0.0.1',
      sourcePort: '40002',
      destinationPort: '443',
    },
    upload: 0,
    download: 0,
    start: new Date().toISOString(),
    chains: ['DIRECT'],
    rule: 'Domain',
    rulePayload: 'mainland.example.test',
  },
]

const theme = createTheme({
  palette: { background: { default: '#f4f5f7', paper: '#fff' } },
  typography: {
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  },
})

export function Preview() {
  const state = usePreviewState()
  const snapshot = state.snapshot

  useEffect(() => {
    const receiveSnapshot = (event: Event) => {
      const detail = (event as CustomEvent<LabSnapshot>).detail
      changePreviewState({
        target: 'unknown',
        snapshot:
          detail?.version && Array.isArray(detail.connections)
            ? detail
            : undefined,
      })
    }
    window.addEventListener('adaptive-lab-core', receiveSnapshot)
    window.dispatchEvent(new CustomEvent('adaptive-lab-ready'))
    return () =>
      window.removeEventListener('adaptive-lab-core', receiveSnapshot)
  }, [])

  return (
    <Box component="main" sx={{ maxWidth: 1024, mx: 'auto', p: 3 }}>
      <Stack spacing={3}>
        <Alert severity="info">
          {snapshot
            ? '下方连接来自本机回环验证。页面中的模式切换和节点仅供演示，导出使用示例节点。实测请点击右上角「独立代理测试」。'
            : '独立预览。模式切换、节点、内核能力和连接记录均为模拟数据。'}
        </Alert>

        <Paper component="section" sx={{ p: 3 }}>
          <Typography variant="h6" component="h1" sx={{ mb: 2 }}>
            代理模式预览
          </Typography>
          <ClashModeCard preview />
        </Paper>

        <Paper component="section" sx={{ p: 3 }}>
          <Typography variant="h6" component="h2" sx={{ mb: 2 }}>
            测试数据中的手选出口
          </Typography>
          {snapshot ? (
            <Typography sx={{ mb: 2 }}>
              测试内核 {snapshot.version.version} ·{' '}
              {snapshot.version.capabilities?.join(' · ') || '未报告能力'}
            </Typography>
          ) : (
            <FormControl fullWidth sx={{ mb: 2 }}>
              <InputLabel id="preview-target-label">模拟内核</InputLabel>
              <Select
                labelId="preview-target-label"
                label="模拟内核"
                value={state.target}
                onChange={(event) =>
                  changePreviewState({ target: event.target.value })
                }
              >
                <MenuItem value="unknown">旧版或能力未知</MenuItem>
                <MenuItem value="basic">自适应 TCP</MenuItem>
                <MenuItem value="tls">
                  自适应 TCP、Hysteria2、VMess 和 VLESS TLS 探测
                </MenuItem>
              </Select>
            </FormControl>
          )}
          <FormControl fullWidth>
            <InputLabel id="preview-node-label">当前节点</InputLabel>
            <Select
              labelId="preview-node-label"
              label="当前节点"
              value={state.selectedNode}
              onChange={(event) =>
                changePreviewState({ selectedNode: event.target.value })
              }
            >
              {previewNodes.map((node) => (
                <MenuItem key={node.name} value={node.name}>
                  {node.name} · {node.type}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            切换这里的节点后，再打开「自适应」查看候选。列表中的其他节点不会自动加入候选。
          </Typography>
        </Paper>

        <Paper component="section" sx={{ py: 2, overflow: 'hidden' }}>
          <Typography variant="h6" component="h2" sx={{ px: 3, mb: 1 }}>
            {snapshot ? '隔离回环实测快照' : '连接规则和决策示例'}
          </Typography>
          {(snapshot?.connections ?? connections).map((connection) => (
            <VisibleConnectionRowItem
              key={connection.id}
              connection={connection}
              closed
              onShowDetail={() => undefined}
            />
          ))}
        </Paper>
      </Stack>
    </Box>
  )
}

dayjs.extend(relativeTime)
dayjs.locale('zh-cn')
await initializeLanguage('zh')

const root = document.getElementById('root')
if (!root) throw new Error('Missing preview root')
createRoot(root).render(
  <SWRConfig value={{ revalidateOnFocus: false, revalidateOnReconnect: false }}>
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <Preview />
    </ThemeProvider>
  </SWRConfig>,
)
