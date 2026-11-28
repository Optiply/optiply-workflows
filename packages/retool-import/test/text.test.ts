import { appDefinitionSchema } from '@ow/app-definition'
import { describe, expect, it } from 'vitest'
import { convertApp, type RetoolApp, readRetoolExport } from '../src'
import { cutText } from '../src/text'
import { appExport, plugin } from './fixtures'

/** Whether a string has half of a surrogate pair (what jsonb refuses). */
const broken = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)

describe('cutText', () => {
  it('cuts at most max UTF-16 units, never inside a character', () => {
    expect(cutText('short', 80)).toBe('short')
    expect(cutText('abc', 2)).toBe('ab')
    // The emoji is two units at 1–2: cutting at 2 drops it whole.
    expect(cutText('a😀b', 2)).toBe('a')
    expect(cutText('a😀b', 3)).toBe('a😀')
    expect(broken(cutText(`${'x'.repeat(79)}😀`, 80))).toBe(false)
  })
})

describe('Retool import: a long folder name with an emoji at the cut', () => {
  it('keeps whole characters, within the schema', () => {
    const name = `${'f'.repeat(79)}😀 more`
    const app = readRetoolExport(
      appExport([
        plugin('q1', {
          type: 'datasource',
          subtype: 'JavascriptQuery',
          template: { query: 'return 1' },
          folder: name,
        }),
      ]),
    ) as RetoolApp
    const { definition } = convertApp(app, { resources: {} })
    const q = definition.queries[0]
    expect(q?.folder).toBe('f'.repeat(79))
    expect(broken(q?.folder ?? '')).toBe(false)
    expect(appDefinitionSchema.safeParse(definition).success).toBe(true)
  })
})
