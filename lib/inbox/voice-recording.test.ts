import { test } from "node:test"
import assert from "node:assert/strict"
import {
  pickVoiceMime,
  baseMime,
  voiceFilename,
  formatDuration,
  needsOggRemux,
  OGG_MIME,
} from "./voice-recording"

test("prefers ogg opus when the browser can write it (Firefox)", () => {
  assert.equal(pickVoiceMime(() => true), "audio/ogg;codecs=opus")
})

test("Chrome records webm opus, which we re-wrap as ogg", () => {
  // Measured on the shop's own browser: Chromium says false to every
  // audio/ogg and true to audio/webm;codecs=opus. Re-ordering the list alone
  // would have changed nothing there — the re-wrap is the whole fix.
  const chromium = (m: string) => m.startsWith("audio/webm") || m.startsWith("audio/mp4")
  assert.equal(pickVoiceMime(chromium), "audio/webm;codecs=opus")
  assert.equal(needsOggRemux("audio/webm;codecs=opus"), true)
  assert.equal(needsOggRemux("audio/webm"), true)
})

test("mp4 stays as the last resort (Safari), and needs no re-wrap", () => {
  assert.equal(pickVoiceMime((m) => m.startsWith("audio/mp4")), "audio/mp4;codecs=mp4a.40.2")
  assert.equal(pickVoiceMime((m) => m === "audio/mp4"), "audio/mp4")
  assert.equal(needsOggRemux("audio/mp4"), false)
  assert.equal(needsOggRemux("audio/ogg;codecs=opus"), false)
})

test("refuses a browser that can write none of them, and survives throwing checks", () => {
  assert.equal(pickVoiceMime((m) => m === "audio/wav"), null)
  assert.equal(
    pickVoiceMime(() => {
      throw new Error("boom")
    }),
    null
  )
})

test("file name and mime helpers", () => {
  assert.equal(baseMime("audio/mp4;codecs=mp4a.40.2"), "audio/mp4")
  const d = new Date("2026-12-06T15:04:05Z")
  assert.equal(voiceFilename("audio/mp4;codecs=mp4a.40.2", d), "nota-de-voz-20261206150405.m4a")
  assert.equal(voiceFilename("audio/ogg;codecs=opus", d), "nota-de-voz-20261206150405.ogg")
  assert.equal(voiceFilename(OGG_MIME, d), "nota-de-voz-20261206150405.ogg")
  assert.equal(formatDuration(75), "1:15")
  assert.equal(formatDuration(5), "0:05")
})
