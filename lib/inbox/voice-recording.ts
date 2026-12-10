// Helpers for recording a voice note in the inbox composer.
//
// WhatsApp only accepts a few audio containers (AAC/MP4, OGG-Opus, MP3, AMR).
// Browsers differ in what MediaRecorder can produce: Safari/iPad and recent
// Chrome record audio/mp4, Firefox records audio/ogg, and older Chrome only
// records audio/webm — which WhatsApp rejects. We pick the first container the
// browser supports that the channel will accept, and refuse to record otherwise
// rather than sending something the customer never receives.

export const VOICE_MIME_CANDIDATES = [
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/ogg;codecs=opus",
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
