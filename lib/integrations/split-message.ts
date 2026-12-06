// Split a long reply into several messages that fit a channel's length limit.
// Instagram rejects any text over 1,000 characters (the whole reply was lost);
// Messenger over 2,000. We cut at paragraph, then line, then sentence, then
// word boundaries so each part still reads naturally.

export const INSTAGRAM_MAX_CHARS = 950
export const FACEBOOK_MAX_CHARS = 1900

export function splitMessage(text: string, maxChars: number): string[] {
  const clean = text.trim()
  if (clean.length <= maxChars) return clean ? [clean] : []

  const parts: string[] = []
  let rest = clean
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars + 1)
    let cut = window.lastIndexOf("\n\n")
    if (cut < maxChars * 0.3) cut = window.lastIndexOf("\n")
    if (cut < maxChars * 0.3) {
      const m = Array.from(window.matchAll(/[.!?]\s/g)).pop()
      cut = m && m.index !== undefined ? m.index + 1 : -1
    }
    if (cut < maxChars * 0.3) cut = window.lastIndexOf(" ")
    if (cut <= 0) cut = maxChars
    parts.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) parts.push(rest)
  return parts.filter(Boolean)
}
