import { previewProxyView, usePreviewState } from './state'

const refresh = async () => undefined

export const useProfiles = () => ({ current: { uid: 'preview' } })

export const useProxiesData = () => {
  usePreviewState()
  return {
    proxyView: previewProxyView(),
    isProxyViewPending: false,
    isProxyViewError: false,
  }
}

export const useClashConfigData = () => {
  const state = usePreviewState()
  return { clashConfig: { mode: state.mode }, isClashConfigPending: false }
}

export const useCoreDataStatus = () => {
  usePreviewState()
  return { isCoreDataPending: false }
}

export const useAppRefreshers = () => {
  usePreviewState()
  return {
    refreshProxy: refresh,
    refreshClashConfig: refresh,
    refreshRules: refresh,
    refreshSysproxy: refresh,
    refreshRuleProviders: refresh,
    refreshAll: refresh,
  }
}
