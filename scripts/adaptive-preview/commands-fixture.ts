import { changePreviewState } from './state'

export const patchClashMode = async (mode: string) => {
  changePreviewState({ mode })
}

export const enableAdaptiveMode = async () => {
  throw new Error('The isolated preview cannot change a live core')
}
