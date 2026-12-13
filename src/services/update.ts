import type { CheckOptions, Update } from '@tauri-apps/plugin-updater'

export const checkForUpdate = async (
  _options?: CheckOptions,
): Promise<Update | null> => {
  throw new Error(
    'In-app updates are disabled. Download releases from allexxex/clash-verge-adaptive on GitHub.',
  )
}
