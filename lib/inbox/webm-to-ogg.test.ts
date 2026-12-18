import { test } from "node:test"
import assert from "node:assert/strict"
import { webmOpusToOgg, opusPacketSamples, looksLikeOgg, looksLikeWebm } from "./webm-to-ogg"

// ---------------------------------------------------------------------------
// A minimal WebM writer, enough to look like what MediaRecorder produces.
// ---------------------------------------------------------------------------

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** EBML size vint, marker included. */
function size(n: number): Uint8Array {
  if (n < 0x7f) return new Uint8Array([0x80 | n])
  if (n < 0x3fff) return new Uint8Array([0x40 | (n >> 8), n & 0xff])
  return new Uint8Array([0x20 | (n >> 16), (n >> 8) & 0xff, n & 0xff])
}

function el(id: number[], payload: Uint8Array): Uint8Array {
  return concat([new Uint8Array(id), size(payload.length), payload])
}

/** The same, with the "unknown length" size MediaRecorder writes while streaming. */
function elUnknown(id: number[], payload: Uint8Array): Uint8Array {
  return concat([new Uint8Array(id), new Uint8Array([0xff]), payload])
}

function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i)
  return out
}

const ID_SEGMENT = [0x18, 0x53, 0x80, 0x67]
const ID_TRACKS = [0x16, 0x54, 0xae, 0x6b]
const ID_TRACK_ENTRY = [0xae]
const ID_TRACK_NUMBER = [0xd7]
const ID_CODEC_ID = [0x86]
const ID_CODEC_PRIVATE = [0x63, 0xa2]
const ID_CLUSTER = [0x1f, 0x43, 0xb6, 0x75]
const ID_TIMECODE = [0xe7]
const ID_SIMPLE_BLOCK = [0xa3]

function opusHead(channels = 1): Uint8Array {
  const head = new Uint8Array(19)
  head.set(ascii("OpusHead"), 0)
  head[8] = 1
  head[9] = channels
  head[10] = 0x38 // pre-skip 312
  head[11] = 0x01
  head[12] = 0x80 // 48000
  head[13] = 0xbb
  return head
}

/** A 20 ms Opus packet (TOC config 19, one frame) with recognisable filler. */
function packet(marker: number, length = 40): Uint8Array {
  const p = new Uint8Array(length)
  p[0] = (19 << 3) | 0
  for (let i = 1; i < length; i++) p[i] = (marker + i) & 0xff
  return p
}

function simpleBlock(track: number, payload: Uint8Array): Uint8Array {
  return el(ID_SIMPLE_BLOCK, concat([new Uint8Array([0x80 | track, 0, 0, 0x80]), payload]))
}

function tracks(codec = "A_OPUS", channels = 1): Uint8Array {
  return el(
    ID_TRACKS,
    el(
      ID_TRACK_ENTRY,
      concat([
        el(ID_TRACK_NUMBER, new Uint8Array([1])),
        el(ID_CODEC_ID, ascii(codec)),
        el(ID_CODEC_PRIVATE, opusHead(channels)),
      ])
    )
  )
}

const EBML_HEADER = el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x86], new Uint8Array([1])))

// ---------------------------------------------------------------------------
// An independent Ogg reader. The CRC here is computed bit by bit on purpose:
// reusing the module's own table would make a wrong table pass its own test.
// ---------------------------------------------------------------------------

function crcBitwise(bytes: Uint8Array): number {
  let crc = 0
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc ^ (bytes[i] << 24)) >>> 0
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x80000000) !== 0 ? (((crc << 1) >>> 0) ^ 0x04c11db7) >>> 0 : (crc << 1) >>> 0
    }
  }
  return crc >>> 0
}

interface OggPage {
  headerType: number
  granule: number
  serial: number
  sequence: number
  packets: Uint8Array[]
}

function readOgg(data: Uint8Array): OggPage[] {
  const pages: OggPage[] = []
  let pos = 0
  let carry: Uint8Array[] = []
  while (pos < data.length) {
    assert.ok(pos + 27 <= data.length, "page header runs past the end")
    assert.deepEqual(
      [data[pos], data[pos + 1], data[pos + 2], data[pos + 3]],
      [0x4f, 0x67, 0x67, 0x53],
      "every page starts with OggS"
    )
    assert.equal(data[pos + 4], 0, "stream structure version is 0")
    const headerType = data[pos + 5]
    let granule = 0
    for (let i = 7; i >= 0; i--) granule = granule * 256 + data[pos + 6 + i]
    const serial =
      data[pos + 14] | (data[pos + 15] << 8) | (data[pos + 16] << 16) | (data[pos + 17] << 24)
    const sequence =
      data[pos + 18] | (data[pos + 19] << 8) | (data[pos + 20] << 16) | (data[pos + 21] << 24)
    const stored =
      (data[pos + 22] |
        (data[pos + 23] << 8) |
        (data[pos + 24] << 16) |
        (data[pos + 25] << 24)) >>>
      0
    const segmentCount = data[pos + 26]
    assert.ok(segmentCount >= 1 && segmentCount <= 255, "segment count in range")
    let bodyLength = 0
    for (let i = 0; i < segmentCount; i++) bodyLength += data[pos + 27 + i]
    const pageLength = 27 + segmentCount + bodyLength
    assert.ok(pos + pageLength <= data.length, "page body runs past the end")

    const page = data.slice(pos, pos + pageLength)
    page[22] = 0
    page[23] = 0
    page[24] = 0
    page[25] = 0
    assert.equal(crcBitwise(page), stored, "page checksum")

    // Rebuild packets from the segment table: a run of 255s continues a packet.
    const packets: Uint8Array[] = []
    let at = pos + 27 + segmentCount
    let current: Uint8Array[] = carry
    carry = []
    for (let i = 0; i < segmentCount; i++) {
      const length = data[pos + 27 + i]
      current.push(data.slice(at, at + length))
      at += length
      if (length < 255) {
        packets.push(concat(current))
        current = []
      }
    }
    carry = current
    pages.push({ headerType, granule, serial, sequence, packets })
    pos += pageLength
  }
  assert.equal(carry.length, 0, "no packet left dangling at the end of the stream")
  return pages
}

function allPackets(pages: OggPage[]): Uint8Array[] {
  const out: Uint8Array[] = []
  for (const page of pages) for (const p of page.packets) out.push(p)
  return out
}

// ---------------------------------------------------------------------------

test("opus packet duration comes from the TOC byte", () => {
  assert.equal(opusPacketSamples(new Uint8Array([(19 << 3) | 0])), 960) // 20 ms
  assert.equal(opusPacketSamples(new Uint8Array([(18 << 3) | 0])), 480) // 10 ms
  assert.equal(opusPacketSamples(new Uint8Array([(3 << 3) | 0])), 2880) // 60 ms
  assert.equal(opusPacketSamples(new Uint8Array([(19 << 3) | 1])), 1920) // two frames
  assert.equal(opusPacketSamples(new Uint8Array([(19 << 3) | 3, 4])), 3840) // four frames
  assert.equal(opusPacketSamples(new Uint8Array([])), 0)
  assert.equal(opusPacketSamples(new Uint8Array([(19 << 3) | 3])), 0) // count byte missing
})

test("re-wraps a recording into a valid Ogg Opus stream", () => {
  const sent = [packet(10), packet(60), packet(110)]
  const webm = concat([
    EBML_HEADER,
    elUnknown(ID_SEGMENT, concat([
      tracks(),
      el(ID_CLUSTER, concat([
        el(ID_TIMECODE, new Uint8Array([0])),
        simpleBlock(1, sent[0]),
        simpleBlock(1, sent[1]),
        simpleBlock(1, sent[2]),
      ])),
    ])),
  ])
  assert.ok(looksLikeWebm(webm))

  const result = webmOpusToOgg(webm)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.ok(looksLikeOgg(result.data))
  assert.equal(result.durationMs, 60) // three 20 ms packets

  const pages = readOgg(result.data)
  assert.ok(pages.length >= 3, "head page, tags page, at least one audio page")
  assert.equal(pages[0].headerType, 0x02, "first page is marked beginning-of-stream")
  assert.equal(pages[pages.length - 1].headerType, 0x04, "last page is marked end-of-stream")
  assert.equal(pages[0].granule, 0)
  assert.equal(pages[1].granule, 0)
  assert.equal(pages[pages.length - 1].granule, 2880, "granule counts 48 kHz samples")

  // Sequence numbers run 0,1,2,... and the serial is the same on every page.
  for (let i = 0; i < pages.length; i++) {
    assert.equal(pages[i].sequence, i)
    assert.equal(pages[i].serial, pages[0].serial)
  }

  const packets = allPackets(pages)
  assert.deepEqual(Array.from(packets[0].slice(0, 8)), Array.from(ascii("OpusHead")))
  assert.equal(packets[0][9], 1, "channel count carried over from CodecPrivate")
  assert.deepEqual(Array.from(packets[1].slice(0, 8)), Array.from(ascii("OpusTags")))
  assert.equal(packets.length, 2 + sent.length)
  for (let i = 0; i < sent.length; i++) {
    assert.deepEqual(
      Array.from(packets[2 + i]),
      Array.from(sent[i]),
      `audio packet ${i} is copied through byte for byte`
    )
  }
})

test("keeps every cluster when MediaRecorder writes them with an unknown size", () => {
  // This is the case that matters for a real recording: Chrome streams the file
  // out and leaves the Segment — and on some versions each Cluster — without a
  // length. A parser that descends into them loses the audio of anything longer
  // than a few seconds.
  const sent: Uint8Array[] = []
  const clusters: Uint8Array[] = [tracks()]
  for (let c = 0; c < 40; c++) {
    const blocks: Uint8Array[] = [el(ID_TIMECODE, new Uint8Array([c]))]
    for (let b = 0; b < 5; b++) {
      const p = packet(c * 7 + b)
      sent.push(p)
      blocks.push(simpleBlock(1, p))
    }
    clusters.push(elUnknown(ID_CLUSTER, concat(blocks)))
  }
  const webm = concat([EBML_HEADER, elUnknown(ID_SEGMENT, concat(clusters))])

  const result = webmOpusToOgg(webm)
  assert.equal(result.ok, true)
  if (!result.ok) return
  const packets = allPackets(readOgg(result.data))
  assert.equal(packets.length, 2 + sent.length, "all 200 packets survive")
  assert.equal(result.durationMs, 4000, "200 packets of 20 ms")
  for (let i = 0; i < sent.length; i++) {
    assert.deepEqual(Array.from(packets[2 + i]), Array.from(sent[i]))
  }
})

test("splits into several pages and never exceeds 255 segments", () => {
  const sent: Uint8Array[] = []
  const blocks: Uint8Array[] = []
  for (let i = 0; i < 300; i++) {
    const p = packet(i, 60)
    sent.push(p)
    blocks.push(simpleBlock(1, p))
  }
  const webm = concat([
    EBML_HEADER,
    elUnknown(ID_SEGMENT, concat([tracks(), el(ID_CLUSTER, concat(blocks))])),
  ])
  const result = webmOpusToOgg(webm)
  assert.equal(result.ok, true)
  if (!result.ok) return
  const pages = readOgg(result.data)
  assert.ok(pages.length > 3, "long recordings span several audio pages")
  assert.equal(allPackets(pages).length, 2 + sent.length)
  // Granule only ever grows, and lands on the total.
  let previous = -1
  for (const page of pages) {
    assert.ok(page.granule >= previous)
    previous = page.granule
  }
  assert.equal(previous, 300 * 960)
})

test("carries a packet longer than 255 bytes across its segments", () => {
  const big = packet(7, 600) // 600 bytes -> 255 + 255 + 90
  const webm = concat([
    EBML_HEADER,
    elUnknown(ID_SEGMENT, concat([tracks(), el(ID_CLUSTER, simpleBlock(1, big))])),
  ])
  const result = webmOpusToOgg(webm)
  assert.equal(result.ok, true)
  if (!result.ok) return
  const packets = allPackets(readOgg(result.data))
  assert.equal(packets.length, 3)
  assert.deepEqual(Array.from(packets[2]), Array.from(big))
})

test("ignores blocks that belong to another track", () => {
  const mine = packet(3)
  const webm = concat([
    EBML_HEADER,
    elUnknown(ID_SEGMENT, concat([
      tracks(),
      el(ID_CLUSTER, concat([simpleBlock(1, mine), simpleBlock(2, packet(90))])),
    ])),
  ])
  const result = webmOpusToOgg(webm)
  assert.equal(result.ok, true)
  if (!result.ok) return
  const packets = allPackets(readOgg(result.data))
  assert.equal(packets.length, 3)
  assert.deepEqual(Array.from(packets[2]), Array.from(mine))
})

test("says no, with a reason, instead of producing a broken file", () => {
  const notOpus = concat([
    EBML_HEADER,
    elUnknown(ID_SEGMENT, concat([
      tracks("A_VORBIS"),
      el(ID_CLUSTER, simpleBlock(1, packet(1))),
    ])),
  ])
  const vorbis = webmOpusToOgg(notOpus)
  assert.equal(vorbis.ok, false)
  if (!vorbis.ok) assert.match(vorbis.reason, /Opus/)

  const noAudio = concat([EBML_HEADER, elUnknown(ID_SEGMENT, tracks())])
  const empty = webmOpusToOgg(noAudio)
  assert.equal(empty.ok, false)

  assert.equal(webmOpusToOgg(new Uint8Array(0)).ok, false)
  assert.equal(webmOpusToOgg(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])).ok, false)
})

test("refuses a laced block rather than guessing at its frames", () => {
  // flags bit pattern 0x06 = EBML lacing. Chrome does not use lacing for Opus,
  // so if it ever shows up we want a clear no, not a stream built on a guess.
  const laced = el(
    ID_SIMPLE_BLOCK,
    concat([new Uint8Array([0x81, 0, 0, 0x86]), packet(2)])
  )
  const webm = concat([
    EBML_HEADER,
    elUnknown(ID_SEGMENT, concat([tracks(), el(ID_CLUSTER, laced)])),
  ])
  const result = webmOpusToOgg(webm)
  assert.equal(result.ok, false)
})

test("falls back to a synthetic OpusHead when CodecPrivate is missing", () => {
  const webm = concat([
    EBML_HEADER,
    elUnknown(ID_SEGMENT, concat([
      el(
        ID_TRACKS,
        el(
          ID_TRACK_ENTRY,
          concat([el(ID_TRACK_NUMBER, new Uint8Array([1])), el(ID_CODEC_ID, ascii("A_OPUS"))])
        )
      ),
      el(ID_CLUSTER, simpleBlock(1, packet(5))),
    ])),
  ])
  const result = webmOpusToOgg(webm)
  assert.equal(result.ok, true)
  if (!result.ok) return
  const packets = allPackets(readOgg(result.data))
  assert.deepEqual(Array.from(packets[0].slice(0, 8)), Array.from(ascii("OpusHead")))
  assert.equal(packets[0].length, 19)
})

test("stereo recordings keep their channel count", () => {
  const webm = concat([
    EBML_HEADER,
    elUnknown(ID_SEGMENT, concat([
      tracks("A_OPUS", 2),
      el(ID_CLUSTER, simpleBlock(1, packet(5))),
    ])),
  ])
  const result = webmOpusToOgg(webm)
  assert.equal(result.ok, true)
  if (!result.ok) return
  const packets = allPackets(readOgg(result.data))
  assert.equal(packets[0][9], 2)
})
