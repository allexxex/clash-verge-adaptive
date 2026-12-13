export const CLASH_MODES = ['rule', 'global', 'direct', 'adaptive'] as const
export type ClashMode = (typeof CLASH_MODES)[number]

const isClashMode = (mode: string): mode is ClashMode =>
  (CLASH_MODES as readonly string[]).includes(mode)

const toClashMode = (mode?: string | null) => {
  const normalized = mode?.toLowerCase()
  return normalized && isClashMode(normalized) ? normalized : undefined
}

// Adaptive installs a private rule table in Mihomo, so its controller
// reports "rule". Only the saved application mode disambiguates the two.
export const resolveClashMode = (
  controller?: string | null,
  saved?: string | null,
  runtime?: string | null,
) => {
  const current = toClashMode(controller)
  const persisted = toClashMode(saved)
  if (persisted === 'adaptive' && (!current || current === 'rule')) {
    return 'adaptive'
  }
  return current ?? persisted ?? toClashMode(runtime)
}
