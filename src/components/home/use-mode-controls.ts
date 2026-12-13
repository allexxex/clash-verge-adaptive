import { useLockFn } from 'ahooks'
import { useState } from 'react'
import type { BaseConfig } from 'tauri-plugin-mihomo-api'

import { useClashMode, useRuntimeConfig } from '@/hooks/use-clash'
import {
  useAppRefreshers,
  useClashConfigData,
  useCoreDataStatus,
} from '@/providers/app-data-context'
import { enableAdaptiveMode, patchClashMode } from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import { setCacheData } from '@/services/query-client'

import { adaptiveExit } from './adaptive-routing'
import { type ClashMode, resolveClashMode } from './clash-mode-model'

export function useModeControls() {
  const { clashConfig } = useClashConfigData()
  const { isCoreDataPending } = useCoreDataStatus()
  const {
    refreshClashConfig,
    refreshProxy,
    refreshRules,
    refreshRuleProviders,
  } = useAppRefreshers()

  const [optimisticMode, setOptimisticMode] = useState<ClashMode | null>(null)
  const [adaptiveOpen, setAdaptiveOpen] = useState(false)
  const [applying, setApplying] = useState(false)

  const controllerMode = clashConfig?.mode
  const needFallback = !controllerMode
  const {
    data: backendMode,
    isPending: isBackendModePending,
    refetch: refetchBackendMode,
  } = useClashMode()
  const {
    data: runtimeConfig,
    isPending: isRuntimeConfigPending,
    refetch: refetchRuntime,
  } = useRuntimeConfig(needFallback || backendMode === 'adaptive')
  const resolvedMode = resolveClashMode(
    controllerMode,
    backendMode,
    runtimeConfig?.mode,
  )
  const currentMode = optimisticMode ?? resolvedMode
  const exit = adaptiveExit(runtimeConfig)

  const onChangeMode = useLockFn(async (mode: ClashMode) => {
    if (applying) return
    if (mode === 'adaptive') {
      setAdaptiveOpen(true)
      return
    }
    setAdaptiveOpen(false)
    if (mode === currentMode) return

    setOptimisticMode(mode)
    try {
      const result = await mutate(() => patchClashMode(mode), {
        id: 'patch-clash-mode',
        errorNotice: false,
      })
      if (!result.ok) {
        setOptimisticMode(null)
        return
      }
    } catch (error) {
      setOptimisticMode(null)
      showNotice.error(error)
      return
    }

    // Write through the live cache to avoid flashing the old mode during refetch.
    setCacheData<BaseConfig>(['getClashConfig'], (old) =>
      old ? { ...old, mode } : old,
    )
    setCacheData(['getClashMode'], mode)
    await Promise.allSettled([
      refreshClashConfig(),
      refetchBackendMode(),
      ...(currentMode === 'adaptive'
        ? [
            refetchRuntime(),
            refreshProxy(),
            refreshRules(),
            refreshRuleProviders(),
          ]
        : []),
    ])
    setOptimisticMode(null)
  })

  const activate = useLockFn(
    async (
      profile: string,
      node: string,
      probe: boolean,
      pin: boolean,
      persist: boolean,
      network: string,
      retestMinutes: number,
    ) => {
      if (optimisticMode !== null) return
      setApplying(true)
      try {
        const result = await mutate(
          () =>
            enableAdaptiveMode(
              profile,
              node,
              probe,
              pin,
              persist,
              network,
              retestMinutes,
            ),
          {
            id: 'patch-clash-mode',
            errorNotice: false,
          },
        )
        if (!result.ok) return
        setCacheData(['getClashMode'], 'adaptive')
        setCacheData(['getAdaptiveSelection', profile], {
          profile,
          node,
          pin,
          persist,
          network,
          retestMinutes,
          probe,
        })
        setCacheData<BaseConfig>(['getClashConfig'], (old) =>
          old ? { ...old, mode: 'rule' } : old,
        )
        await Promise.allSettled([
          refreshClashConfig(),
          refetchBackendMode(),
          refetchRuntime(),
          refreshProxy(),
          refreshRules(),
          refreshRuleProviders(),
        ])
        setAdaptiveOpen(false)
      } catch (error) {
        showNotice.error(error)
      } finally {
        setApplying(false)
      }
    },
  )

  return {
    currentMode,
    exit,
    adaptiveOpen,
    setAdaptiveOpen,
    onChangeMode,
    activate,
    switching: applying || optimisticMode !== null,
    pending:
      isCoreDataPending || isRuntimeConfigPending || isBackendModePending,
  }
}
