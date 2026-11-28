/**
 * The longest start of `text` at most `max` UTF-16 units long (what a schema's `.max()` counts) without splitting a
 * character: `.slice` can keep half of an emoji (a lone surrogate), which Postgres' jsonb refuses to store.
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text
  let out = ''
  for (const ch of text) {
    if (out.length + ch.length > max) break
    out += ch
  }
  return out
}
