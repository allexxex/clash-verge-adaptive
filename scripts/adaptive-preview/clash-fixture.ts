import { previewRuntime, usePreviewState } from './state'

export const useCoreVersion = () => {
  const { snapshot, target } = usePreviewState()
  const capabilities =
    target === 'tls'
      ? [
          'destination-aware',
          'destination-vless-tls',
          'destination-vmess-tls',
          'destination-hysteria2-tls',
        ]
      : target === 'basic'
        ? ['destination-aware']
        : []
  return {
    data: snapshot?.version ?? { capabilities },
    isFetching: false,
    error: undefined,
  }
}

export const useAdaptiveSelection = () => ({ data: null, isFetching: false })

export const useRuntimeConfig = () => {
  usePreviewState()
  return {
    data: previewRuntime(),
    isPending: false,
    isFetching: false,
    refetch: async () => ({ data: previewRuntime() }),
  }
}

export const useClashMode = () => {
  const state = usePreviewState()
  return {
    data: state.mode,
    isPending: false,
    refetch: async () => ({ data: state.mode }),
  }
}
