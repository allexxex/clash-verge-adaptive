import type { AppUpdateInfo } from './bindings'
import { checkAppUpdate } from './cmds'

export const ADAPTIVE_RELEASES =
  'https://github.com/allexxex/clash-verge-adaptive/releases/latest'

let pending: Promise<AppUpdateInfo | null> | undefined

export const checkForUpdate = () => {
  pending ??= checkAppUpdate().finally(() => {
    pending = undefined
  })
  return pending
}
