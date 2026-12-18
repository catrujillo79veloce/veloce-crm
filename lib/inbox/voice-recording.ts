// Helpers for recording a voice note in the inbox composer.
//
// WhatsApp only accepts a few audio containers (OGG-Opus, AAC/MP4, MP3, AMR)
// and browsers differ in what MediaRecorder can produce. We used to prefer
// audio/mp4 (AAC): Meta accepted it, but WhatsApp refused every one of them
// through Telnyx on the shop's 305 — four sends on 17 December, four 40008s,
// while a PNG from the same bucket went through fine. Ogg/Opus is what
// WhatsApp's own app uses for voice notes, so that is what we send now.
//
// Chrome cannot *write* an Ogg file (isTypeSupported("audio/ogg") is false on
// Chromium, measured on the shop's own browser), but it can write the Opus
// packets an Ogg file is made of, inside a WebM envelope. So we record
// audio/webm;codecs=opus and swap the envelope afterwards — see
// lib/inbox/webm-to-ogg.ts. Firefox writes Ogg directly and needs no swap.
// Safari can only produce mp4, which stays last: it is the broken-on-305 route,
// but on that browser it is the only route there is.
export const VOICE_MIME_CANDIDATES = [
  "audio/ogg;codecs=opus",
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
] as const

/** First recording format this browser supports that WhatsApp accepts. */
export function pickVoiceMime(
  isSupported: (mime: string) => boolean
): string | null {
  for (const candidate of VOICE_MIME_CANDIDATES) {
    try {
      if (isSupported(candidate)) return candidate
    } catch {
      // Some browsers throw on unknown types — treat as unsupported.
    }
  }
  return null
}

/** "audio/mp4;codecs=mp4a.40.2" -> "audio/mp4" */
export function baseMime(mime: string): string {
  return mime.split(";")[0].trim().toLowerCase()
}

/**
 * True when what the browser recorded has to be re-wrapped before sending.
 * WebM holds the right audio in the wrong envelope; everything else we record
 * is already a container WhatsApp accepts.
 */
export function needsOggRemux(mime: string): boolean {
  return baseMime(mime) === "audio/webm"
}

/** What the file becomes once a WebM recording has been re-wrapped. */
export const OGG_MIME = "audio/ogg"

export function voiceFilename(mime: string, now: Date = new Date()): string {
  const ext = baseMime(mime) === "audio/ogg" ? "ogg" : "m4a"
  const stamp = now.toISOString().slice(0, 19).replace(/[-:T]/g, "")
  return `nota-de-voz-${stamp}.${ext}`
}

/** 75 -> "1:15" */
export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`
}
