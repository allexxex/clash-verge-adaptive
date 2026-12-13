import { describe, expect, it } from 'vitest'

import { CLASH_MODES, resolveClashMode } from './clash-mode-model'

describe('mode shown by Home and Proxies', () => {
  it('exposes the same four modes on both pages', () => {
    expect(CLASH_MODES).toEqual(['rule', 'global', 'direct', 'adaptive'])
  })

  it.each([
    ['Rule', 'adaptive', 'rule', 'adaptive'],
    ['rule', 'rule', 'rule', 'rule'],
    ['Global', 'adaptive', 'rule', 'global'],
    ['Direct', 'adaptive', 'rule', 'direct'],
    [undefined, 'adaptive', 'rule', 'adaptive'],
    [null, null, 'direct', 'direct'],
    ['invalid', 'global', undefined, 'global'],
    [null, null, null, undefined],
  ])(
    'resolves %s with saved %s and runtime %s to %s',
    (live, saved, runtime, expected) => {
      expect(resolveClashMode(live, saved, runtime)).toBe(expected)
    },
  )
})
