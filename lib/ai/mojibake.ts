// ---------------------------------------------------------------------------
// Repairs text whose UTF-8 bytes were read as Latin-2 (ISO-8859-2).
//
// Seen in production from 23-dic-2026, right after the move to Sonnet 5.5: in
// one chat full of photos and videos the model wrote "ÂĄGracias! đ ... Âż"
// instead of "¡Gracias! 😍 ... ¿". Once one broken reply is in the history the
// model copies the style in later replies of that chat. So the bot's output is
// repaired before it is sent, and the history is repaired before the model
// reads it.
//
// How: every run of non-ASCII characters that all exist in Latin-2 is turned
// back into those bytes and decoded as UTF-8. A run is replaced only if it
// decodes cleanly and to something different, so normal Spanish ("ñ", "á", a
// lone "¿") is never touched: a single Latin-2 byte is never valid UTF-8.
// ---------------------------------------------------------------------------

const latin2 = new TextDecoder("iso-8859-2")
const utf8 = new TextDecoder("utf-8", { fatal: true })

/** Latin-2 character → its byte (0x80–0xFF). */
const BYTE_OF = new Map<string, number>()
for (let b = 0x80; b <= 0xff; b++) {
  BYTE_OF.set(latin2.decode(new Uint8Array([b])), b)
}

/** Quick test, so clean text costs nothing. */
const SUSPECT = /[ÂĂĹđ]/

export function repairMojibake(text: string): string {
  if (!text || !SUSPECT.test(text)) return text
  return text.replace(/[^\x00-\x7f]+/g, (run) => {
    const bytes: number[] = []
    for (const ch of run) {
      const b = BYTE_OF.get(ch)
      if (b === undefined) return run
      bytes.push(b)
    }
    try {
      const fixed = utf8.decode(new Uint8Array(bytes))
      return fixed && fixed !== run ? fixed : run
    } catch {
      return run
    }
  })
}
