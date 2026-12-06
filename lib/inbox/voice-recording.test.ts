import { test } from "node:test"
import assert from "node:assert/strict"
import {
  pickVoiceMime,
  baseMime,
  voiceFilename,
  formatDuration,
} from "./voice-recording"

test("prefers mp4 when the browser supports it", () => {
  assert.equal(pickVoiceMime(() => true), "audio/mp4;codecs=mp4a.40.2")
  assert.equal(pickVoiceMime((m) => m === "audio/mp4"), "audio/mp4")
})

test("falls back to ogg opus (Firefox)", () => {
  assert.equal(
    pickVoiceMime((m) => m.startsWith("audio/ogg") || m.startsWith("audio/webm")),
    "audio/ogg;codecs=opus"
  )
})

test("refuses webm-only browsers and survives throwing checks", () => {
  assert.equal(pickVoiceMime((m) => m.startsWith("audio/webm")), null)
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
  assert.equal(formatDuration(75), "1:15")
  assert.equal(formatDuration(5), "0:05")
})
