// ---------------------------------------------------------------------------
// Re-wrap a browser WebM/Opus recording as Ogg/Opus, without re-encoding.
//
// Why this exists: WhatsApp accepts five audio containers and WebM is not one
// of them, so Chrome's native recording format can never be sent. Until now the
// composer worked around that by recording audio/mp4 (AAC) instead — which Meta
// accepts, but which WhatsApp refused every single time it went out through
// Telnyx on the shop's 305 (error 40008, four sends, four failures). Ogg/Opus is
// the format WhatsApp's own app uses for voice notes, and it is the only one
// Chrome can produce: not as a container (MediaRecorder cannot write Ogg on
// Chromium) but as a codec — audio/webm;codecs=opus holds exactly the Opus
// packets an .ogg file is made of.
//
// So we take the packets out of the Matroska/WebM envelope and put them into an
// Ogg one. No decoding, no re-encoding, no quality loss: the audio bytes are
// copied through untouched and only the wrapper around them changes.
//
// Everything here works on plain byte arrays so it can be unit-tested in Node,
// but it is meant to run in the browser right after recording, before upload.
// ---------------------------------------------------------------------------

export type RemuxResult =
  | { ok: true; data: Uint8Array; durationMs: number }
  | { ok: false; reason: string }

// --- EBML element ids we care about ---------------------------------------
const ID_SEGMENT = 0x18538067
const ID_TRACKS = 0x1654ae6b
const ID_TRACK_ENTRY = 0xae
const ID_TRACK_NUMBER = 0xd7
const ID_CODEC_ID = 0x86
const ID_CODEC_PRIVATE = 0x63a2
const ID_CLUSTER = 0x1f43b675
const ID_BLOCK_GROUP = 0xa0
const ID_SIMPLE_BLOCK = 0xa3
const ID_BLOCK = 0xa1

/** Elements we descend into instead of reading as a value. */
const MASTER_IDS = [ID_SEGMENT, ID_TRACKS, ID_TRACK_ENTRY, ID_CLUSTER, ID_BLOCK_GROUP]

interface Vint {
  value: number
  length: number
  unknown: boolean
}

/** An EBML id: the marker bits stay, because the id *is* those raw bytes. */
function readId(buf: Uint8Array, pos: number): Vint | null {
  if (pos >= buf.length) return null
  const first = buf[pos]
  if (first === 0) return null
  let length = 1
  for (let mask = 0x80; mask > 0 && (first & mask) === 0; mask >>= 1) length++
  if (length > 4 || pos + length > buf.length) return null
  let value = 0
  for (let i = 0; i < length; i++) value = value * 256 + buf[pos + i]
  return { value, length, unknown: false }
}

/** An EBML size: the marker bit is stripped. All-ones means "unknown". */
function readSize(buf: Uint8Array, pos: number): Vint | null {
  if (pos >= buf.length) return null
  const first = buf[pos]
  if (first === 0) return null
  let length = 1
  let mask = 0x80
  while (mask > 0 && (first & mask) === 0) {
    length++
    mask >>= 1
  }
  if (length > 8 || pos + length > buf.length) return null
  let value = first & (mask - 1)
  let allOnes = value === mask - 1
  for (let i = 1; i < length; i++) {
    const b = buf[pos + i]
    value = value * 256 + b
    if (b !== 0xff) allOnes = false
  }
  return { value, length, unknown: allOnes }
}

/** A size-style vint used inside a block for the track number. */
function readTrackNumber(buf: Uint8Array, pos: number): Vint | null {
  return readSize(buf, pos)
}

function readUint(buf: Uint8Array, start: number, end: number): number {
  let value = 0
  for (let i = start; i < end; i++) value = value * 256 + buf[i]
  return value
}

function readAscii(buf: Uint8Array, start: number, end: number): string {
  let out = ""
  for (let i = start; i < end; i++) {
    const b = buf[i]
    if (b === 0) break
    out += String.fromCharCode(b)
  }
  return out
}

// --- Opus packet timing ----------------------------------------------------

// Frame length per TOC config (0..31), in samples at 48 kHz.
// SILK 10/20/40/60 ms x3 bandwidths, hybrid 10/20 ms x2, CELT 2.5/5/10/20 x4.
const FRAME_SAMPLES: number[] = [
  480, 960, 1920, 2880, 480, 960, 1920, 2880, 480, 960, 1920, 2880, 480, 960, 480, 960, 120, 240,
  480, 960, 120, 240, 480, 960, 120, 240, 480, 960, 120, 240, 480, 960,
]

/** How many 48 kHz samples this Opus packet carries (0 if unreadable). */
export function opusPacketSamples(packet: Uint8Array): number {
  if (packet.length < 1) return 0
  const toc = packet[0]
  const perFrame = FRAME_SAMPLES[toc >> 3]
  const code = toc & 0x03
  let frames: number
  if (code === 0) frames = 1
  else if (code === 1 || code === 2) frames = 2
  else {
    if (packet.length < 2) return 0
    frames = packet[1] & 0x3f
  }
  if (frames < 1 || frames > 48) return 0
  return perFrame * frames
}

// --- Ogg writing -----------------------------------------------------------

let CRC_TABLE: Uint32Array | null = null

/** Ogg's CRC-32: polynomial 0x04c11db7, no reflection, no final xor. */
function crcTable(): Uint32Array {
  if (CRC_TABLE) return CRC_TABLE
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let r = i << 24
    for (let j = 0; j < 8; j++) {
      r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
    }
    table[i] = r >>> 0
  }
  CRC_TABLE = table
  return table
}

function oggCrc(bytes: Uint8Array): number {
  const table = crcTable()
  let crc = 0
  for (let i = 0; i < bytes.length; i++) {
    crc = (((crc << 8) >>> 0) ^ table[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0
  }
  return crc >>> 0
}

function writeUint32LE(buf: Uint8Array, pos: number, value: number): void {
  buf[pos] = value & 0xff
  buf[pos + 1] = (value >>> 8) & 0xff
  buf[pos + 2] = (value >>> 16) & 0xff
  buf[pos + 3] = (value >>> 24) & 0xff
}

/**
 * One Ogg page holding whole packets.
 *
 * `granule` is the running total of 48 kHz samples; it is written as 64 bits
 * little-endian in two halves, because this project compiles to ES5 and has no
 * BigInt to write it in one go.
 */
function buildPage(
  packets: Uint8Array[],
  granule: number,
  serial: number,
  sequence: number,
  headerType: number
): Uint8Array {
  const segments: number[] = []
  let bodyLength = 0
  for (const packet of packets) {
    let left = packet.length
    while (left >= 255) {
      segments.push(255)
      left -= 255
    }
    segments.push(left)
    bodyLength += packet.length
  }
  const page = new Uint8Array(27 + segments.length + bodyLength)
  page[0] = 0x4f // O
  page[1] = 0x67 // g
  page[2] = 0x67 // g
  page[3] = 0x53 // S
  page[4] = 0 // stream structure version
  page[5] = headerType
  const granuleLow = granule % 4294967296
  const granuleHigh = Math.floor(granule / 4294967296)
  writeUint32LE(page, 6, granuleLow)
  writeUint32LE(page, 10, granuleHigh)
  writeUint32LE(page, 14, serial)
  writeUint32LE(page, 18, sequence)
  // 22..25 is the checksum, left at zero while it is computed.
  page[26] = segments.length
  for (let i = 0; i < segments.length; i++) page[27 + i] = segments[i]
  let at = 27 + segments.length
  for (const packet of packets) {
    page.set(packet, at)
    at += packet.length
  }
  writeUint32LE(page, 22, oggCrc(page))
  return page
}

function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff
  return out
}

/** The OpusHead every Ogg Opus stream starts with (mono, 48 kHz). */
function defaultOpusHead(): Uint8Array {
  const head = new Uint8Array(19)
  head.set(asciiBytes("OpusHead"), 0)
  head[8] = 1 // version
  head[9] = 1 // channels
  head[10] = 0x38 // pre-skip 312, little-endian
  head[11] = 0x01
  writeUint32LE(head, 12, 48000) // original sample rate
  head[16] = 0 // output gain
  head[17] = 0
  head[18] = 0 // channel mapping family
  return head
}

function opusTags(): Uint8Array {
  const vendor = asciiBytes("veloce-crm")
  const packet = new Uint8Array(8 + 4 + vendor.length + 4)
  packet.set(asciiBytes("OpusTags"), 0)
  writeUint32LE(packet, 8, vendor.length)
  packet.set(vendor, 12)
  writeUint32LE(packet, 12 + vendor.length, 0) // no user comments
  return packet
}

// --- The remux itself ------------------------------------------------------

/** Keep pages small and even, the way a real Opus encoder writes them. */
const MAX_SEGMENTS_PER_PAGE = 250
const MAX_BODY_PER_PAGE = 4000

interface ParsedWebm {
  opusHead: Uint8Array | null
  packets: Uint8Array[]
  codec: string
  laced: boolean
}

function parseWebm(buf: Uint8Array): ParsedWebm {
  const found: ParsedWebm = { opusHead: null, packets: [], codec: "", laced: false }
  let audioTrack = -1
  // The TrackEntry being read, committed when the next one starts or the
  // first block arrives.
  let entryNumber = -1
  let entryCodec = ""
  let entryPrivate: Uint8Array | null = null
  let entryOpen = false

  const commitEntry = (): void => {
    if (!entryOpen) return
    entryOpen = false
    if (entryCodec === "A_OPUS" && audioTrack === -1) {
      audioTrack = entryNumber
      found.codec = entryCodec
      found.opusHead = entryPrivate
    } else if (!found.codec) {
      found.codec = entryCodec
    }
  }

  const takeBlock = (start: number, end: number): void => {
    const track = readTrackNumber(buf, start)
    if (!track) return
    if (audioTrack !== -1 && track.value !== audioTrack) return
    let at = start + track.length
    if (at + 3 > end) return
    at += 2 // relative timestamp, unused: we time the stream from the packets
    const flags = buf[at]
    at += 1
    if (((flags >> 1) & 0x03) !== 0) {
      // Laced blocks pack several frames into one block. Chrome does not use
      // lacing for Opus, so rather than guess at it we stop and let the caller
      // fall back instead of shipping a stream we built on an assumption.
      found.laced = true
      return
    }
    if (at < end) found.packets.push(buf.subarray(at, end))
  }

  // A flat scan, not a recursive one. MediaRecorder streams the file out
  // without knowing how long it will be, so the Segment — and on some Chrome
  // versions every Cluster — carries an "unknown" size. Recursing on those
  // would nest each cluster inside the previous one and bury the audio of a
  // recording longer than a few seconds. Instead we step *through* the
  // containers we care about and read their children in this same loop, so
  // nothing nests and the depth never grows. Everything else (SeekHead, Info,
  // Cues, Tags) is skipped whole, which also keeps their child ids from ever
  // being mistaken for ours.
  let pos = 0
  while (pos < buf.length) {
    const id = readId(buf, pos)
    if (!id) break
    const sizeAt = pos + id.length
    const size = readSize(buf, sizeAt)
    if (!size) break
    const contentAt = sizeAt + size.length
    const contentEnd = size.unknown ? buf.length : Math.min(buf.length, contentAt + size.value)
    if (contentEnd < contentAt) break

    if (MASTER_IDS.indexOf(id.value) !== -1) {
      if (id.value === ID_TRACK_ENTRY) {
        commitEntry()
        entryOpen = true
        entryNumber = -1
        entryCodec = ""
        entryPrivate = null
      }
      pos = contentAt // step into it; its children are read by this same loop
      continue
    }

    if (id.value === ID_TRACK_NUMBER) {
      entryNumber = readUint(buf, contentAt, contentEnd)
    } else if (id.value === ID_CODEC_ID) {
      entryCodec = readAscii(buf, contentAt, contentEnd)
    } else if (id.value === ID_CODEC_PRIVATE) {
      entryPrivate = buf.subarray(contentAt, contentEnd)
    } else if (id.value === ID_SIMPLE_BLOCK || id.value === ID_BLOCK) {
      commitEntry()
      takeBlock(contentAt, contentEnd)
    }

    if (size.unknown) break // a value of unknown length: nothing left to read
    pos = contentEnd
  }
  commitEntry()
  return found
}

/**
 * WebM/Opus bytes in, Ogg/Opus bytes out.
 *
 * Returns `ok: false` with a reason instead of throwing, so the caller can tell
 * the person something true ("this recording could not be converted") rather
 * than uploading a file the customer would never be able to play.
 */
export function webmOpusToOgg(input: Uint8Array, serial = 0x56454c4f): RemuxResult {
  if (input.length < 4) return { ok: false, reason: "la grabación llegó vacía" }
  const parsed = parseWebm(input)
  if (parsed.laced) return { ok: false, reason: "el audio viene en un formato que no sabemos abrir" }
  if (parsed.codec && parsed.codec !== "A_OPUS") {
    return { ok: false, reason: `la grabación no es Opus sino ${parsed.codec}` }
  }
  if (parsed.packets.length === 0) return { ok: false, reason: "no se encontró audio en la grabación" }

  const head =
    parsed.opusHead && parsed.opusHead.length >= 19 && readAscii(parsed.opusHead, 0, 8) === "OpusHead"
      ? parsed.opusHead
      : defaultOpusHead()

  const pages: Uint8Array[] = []
  let sequence = 0
  pages.push(buildPage([head], 0, serial, sequence++, 0x02)) // beginning of stream
  pages.push(buildPage([opusTags()], 0, serial, sequence++, 0x00))

  let granule = 0
  let batch: Uint8Array[] = []
  let batchSegments = 0
  let batchBody = 0

  const flush = (last: boolean): void => {
    if (batch.length === 0) {
      if (last && pages.length === 2) {
        // Nothing but headers: still close the stream properly.
        pages.push(buildPage([new Uint8Array(0)], granule, serial, sequence++, 0x04))
      }
      return
    }
    pages.push(buildPage(batch, granule, serial, sequence++, last ? 0x04 : 0x00))
    batch = []
    batchSegments = 0
    batchBody = 0
  }

  for (let i = 0; i < parsed.packets.length; i++) {
    const packet = parsed.packets[i]
    const samples = opusPacketSamples(packet)
    if (samples === 0) continue // not a packet we can time; dropping it is safer than mistiming the rest
    const needed = Math.floor(packet.length / 255) + 1
    if (batch.length > 0 && (batchSegments + needed > MAX_SEGMENTS_PER_PAGE || batchBody + packet.length > MAX_BODY_PER_PAGE)) {
      flush(false)
    }
    batch.push(packet)
    batchSegments += needed
    batchBody += packet.length
    granule += samples
  }
  flush(true)

  let total = 0
  for (const page of pages) total += page.length
  const out = new Uint8Array(total)
  let at = 0
  for (const page of pages) {
    out.set(page, at)
    at += page.length
  }
  return { ok: true, data: out, durationMs: Math.round((granule / 48000) * 1000) }
}

/** True when these bytes look like a Matroska/WebM file. */
export function looksLikeWebm(input: Uint8Array): boolean {
  return (
    input.length >= 4 &&
    input[0] === 0x1a &&
    input[1] === 0x45 &&
    input[2] === 0xdf &&
    input[3] === 0xa3
  )
}

/** True when these bytes look like an Ogg file. */
export function looksLikeOgg(input: Uint8Array): boolean {
  return (
    input.length >= 4 &&
    input[0] === 0x4f &&
    input[1] === 0x67 &&
    input[2] === 0x67 &&
    input[3] === 0x53
  )
}
