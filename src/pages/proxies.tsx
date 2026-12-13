import { LanOutlined, LanRounded, WarningRounded } from '@mui/icons-material'
import { Box, Button, ButtonGroup, Typography } from '@mui/material'
import { useLockFn } from 'ahooks'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router'

import { BaseDialog, BasePage, TooltipIcon } from '@/components/base'
import { AdaptiveNodePicker } from '@/components/home/adaptive-routing-dialog'
import { CLASH_MODES } from '@/components/home/clash-mode-model'
import { useModeControls } from '@/components/home/use-mode-controls'
import { ProviderButton } from '@/components/proxy/provider-button'
import {
  parseChainConfigItems,
  type ProxyChainItem,
} from '@/components/proxy/proxy-chain-model'
import { ProxyGroups } from '@/components/proxy/proxy-groups'
import {
  getRuntimeProxyChainConfig,
  updateProxyChainConfigInRuntime,
} from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import { debugLog } from '@/utils/debug'

const ProxyPage = () => {
  const { t } = useTranslation()
  const location = useLocation()
  const navigate = useNavigate()
  const {
    currentMode,
    exit,
    adaptiveOpen,
    setAdaptiveOpen,
    onChangeMode,
    activate,
    switching,
  } = useModeControls()
  const adaptive = currentMode === 'adaptive'
  const showNodes = adaptive || adaptiveOpen
  useEffect(() => {
    if (!location.state?.openAdaptive) return
    setAdaptiveOpen(!adaptive)
    Promise.resolve(navigate('/proxies', { replace: true, state: null })).catch(
      (error) => showNotice.error(error),
    )
  }, [adaptive, location.state, navigate, setAdaptiveOpen])

  // 从 localStorage 恢复链式代理按钮状态
  const [chainEnabled, setIsChainMode] = useState(() => {
    try {
      const saved = localStorage.getItem('proxy-chain-mode-enabled')
      return saved === 'true'
    } catch {
      return false
    }
  })
  const [chainConfirmOpen, setChainConfirmOpen] = useState(false)

  const [chainConfigItems, setChainConfigItems] = useState<
    ProxyChainItem[] | null
  >(null)

  const isChainMode = chainEnabled && !showNodes
  const chainWarning = t('proxies.page.chain.warning')

  const applyChainMode = (enabled: boolean) => {
    setIsChainMode(enabled)
    if (!enabled) setChainConfigItems(null)
    localStorage.setItem('proxy-chain-mode-enabled', enabled.toString())
  }

  const onExitChainMode = useLockFn(async () => {
    // 退出链式代理模式时，清除链式代理配置
    try {
      debugLog('Exiting chain mode, clearing chain configuration')
      const result = await mutate(() => updateProxyChainConfigInRuntime(null), {
        id: 'update-proxy-chain-runtime',
        errorNotice: false,
      })
      if (!result.ok) return
      debugLog('Chain configuration cleared successfully')
    } catch (error) {
      console.error('Failed to clear chain configuration:', error)
      showNotice.error(error)
      return
    }
    applyChainMode(false)
  })

  const onToggleChainMode = () => {
    if (isChainMode) onExitChainMode().catch(() => {})
    else setChainConfirmOpen(true)
  }

  // 当开启链式代理模式时，获取配置数据
  useEffect(() => {
    if (!isChainMode) return

    let cancelled = false

    const fetchChainConfig = async () => {
      try {
        const exitNode = localStorage.getItem('proxy-chain-exit-node')

        if (!exitNode) {
          console.error('No proxy chain exit node found in localStorage')
          if (!cancelled) {
            setChainConfigItems([])
          }
          return
        }

        const configData = await getRuntimeProxyChainConfig(exitNode)
        if (!cancelled) {
          setChainConfigItems(
            configData ? parseChainConfigItems(configData) : [],
          )
        }
      } catch (error) {
        console.error('Failed to get runtime proxy chain config:', error)
        if (!cancelled) {
          setChainConfigItems([])
        }
      }
    }

    fetchChainConfig().catch(() => {})

    return () => {
      cancelled = true
    }
  }, [isChainMode])

  return (
    <BasePage
      full
      contentStyle={{ height: '100%' }}
      title={
        showNodes ? (
          t('home.components.adaptiveRouting.nodes')
        ) : isChainMode ? (
          <Box
            component="span"
            data-tauri-drag-region="true"
            sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}
          >
            {t('proxies.page.title.chainMode')}
            <TooltipIcon
              title={chainWarning}
              icon={WarningRounded}
              color="warning"
              sx={{ p: 0.25 }}
            />
          </Box>
        ) : (
          t('proxies.page.title.default')
        )
      }
      header={
        <Box
          className="proxy-mode-toolbar"
          sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}
        >
          {!showNodes && <ProviderButton />}

          <ButtonGroup
            size="small"
            sx={{ flexShrink: 0 }}
            className="proxy-mode-options"
          >
            {CLASH_MODES.map((mode) => (
              <Button
                key={mode}
                data-clash-mode={mode}
                aria-pressed={mode === currentMode}
                variant={mode === currentMode ? 'contained' : 'outlined'}
                disabled={switching}
                title={
                  mode === 'adaptive' && adaptive
                    ? exit
                      ? t('home.components.clashMode.descriptions.adaptive', {
                          node: exit,
                        })
                      : t('home.components.adaptiveRouting.unavailable')
                    : undefined
                }
                onClick={() => {
                  if (adaptive && mode === 'adaptive') return
                  onChangeMode(mode).catch((error) => showNotice.error(error))
                }}
                sx={{ textTransform: 'capitalize', whiteSpace: 'nowrap' }}
              >
                {mode === 'adaptive'
                  ? t('home.components.clashMode.labels.adaptive')
                  : t(`proxies.page.modes.${mode}`)}
              </Button>
            ))}
          </ButtonGroup>

          <Button
            size="small"
            variant={isChainMode ? 'contained' : 'outlined'}
            disabled={showNodes}
            aria-label={t('proxies.page.actions.toggleChain')}
            title={
              showNodes
                ? t('home.components.adaptiveRouting.issues.chained')
                : t('proxies.page.actions.toggleChain')
            }
            className="proxy-mode-action"
            onClick={onToggleChainMode}
            sx={{ ml: { xs: 0, md: 1 }, flexShrink: 0 }}
            startIcon={
              isChainMode ? (
                <LanRounded fontSize="small" />
              ) : (
                <LanOutlined fontSize="small" />
              )
            }
          >
            <span className="proxy-mode-action-label">
              {t('proxies.page.actions.toggleChain')}
            </span>
          </Button>
        </Box>
      }
    >
      {showNodes ? (
        <AdaptiveNodePicker
          inline
          applying={switching}
          onClose={adaptive ? undefined : () => setAdaptiveOpen(false)}
          onApply={activate}
        />
      ) : (
        <ProxyGroups
          mode={currentMode ?? 'rule'}
          isChainMode={isChainMode}
          chainConfigItems={chainConfigItems}
          onExitChainMode={onExitChainMode}
        />
      )}
      <BaseDialog
        open={chainConfirmOpen}
        title={t('proxies.page.actions.toggleChain')}
        okBtn={t('proxies.page.chain.confirmEnable')}
        cancelBtn={t('proxies.page.chain.keepDisabled')}
        contentSx={{ width: { xs: 320, sm: 420 } }}
        onCancel={() => setChainConfirmOpen(false)}
        onClose={() => setChainConfirmOpen(false)}
        onOk={() => {
          setChainConfirmOpen(false)
          applyChainMode(true)
        }}
      >
        <Typography variant="body2">{chainWarning}</Typography>
      </BaseDialog>
    </BasePage>
  )
}

export default ProxyPage
