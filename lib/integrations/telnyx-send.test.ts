// ---------------------------------------------------------------------------
// Tests for sending through Telnyx when Telnyx does not answer.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { sendTelnyxWhatsAppMedia, sendTelnyxWhatsAppText } from "@/lib/integrations/telnyx"

/** Run `body` with made-up Telnyx settings and a stand-in for fetch. */
async function withFakeTelnyx(
  fakeFetch: (url: string, init: RequestInit) => Promise<Response>,
  body: () => Promise<void>
) {
  const saved = {
    fetch: globalThis.fetch,
    key: process.env.TELNYX_API_KEY,
    number: process.env.TELNYX_WHATSAPP_NUMBER,
  }
  globalThis.fetch = fakeFetch as typeof fetch
  process.env.TELNYX_API_KEY = "test-key"
  process.env.TELNYX_WHATSAPP_NUMBER = "+15550000000"
  try {
    await body()
  } finally {
    globalThis.fetch = saved.fetch
    if (saved.key === undefined) delete process.env.TELNYX_API_KEY
    else process.env.TELNYX_API_KEY = saved.key
    if (saved.number === undefined) delete process.env.TELNYX_WHATSAPP_NUMBER
    else process.env.TELNYX_WHATSAPP_NUMBER = saved.number
  }
}

test("every send carries a time limit", async () => {
  let signal: AbortSignal | null | undefined
  await withFakeTelnyx(
    async (_url, init) => {
      signal = init.signal
      return new Response(JSON.stringify({ data: { id: "msg-1" } }), { status: 200 })
    },
    async () => {
      const result = await sendTelnyxWhatsAppText("+573001110030", "Hola")
      assert.deepEqual(result, { ok: true, messageId: "msg-1" })
    }
  )
  assert.ok(signal instanceof AbortSignal, "fetch got a signal")
})

test("Telnyx not answering in time is a failed send, like a network error", async () => {
  await withFakeTelnyx(
    async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
    },
    async () => {
      const result = await sendTelnyxWhatsAppText("+573001110030", "Hola")
      assert.equal(result.ok, false)
      assert.equal(result.error, "Error de red contactando a Telnyx")
    }
  )
})

// ---------------------------------------------------------------------------
// What the media body actually looks like. Nothing checked this before, and the
// four voice notes that WhatsApp refused on 17 December went out through here.
// ---------------------------------------------------------------------------

/** Send through the media path and hand back the body Telnyx received. */
async function mediaBody(
  kind: "image" | "video" | "audio" | "document",
  link: string,
  caption?: string,
  filename?: string
): Promise<Record<string, any>> {
  let sent: Record<string, any> = {}
  const savedProfile = process.env.TELNYX_MESSAGING_PROFILE_ID
  process.env.TELNYX_MESSAGING_PROFILE_ID = "profile-1"
  try {
    await withFakeTelnyx(
      async (_url, init) => {
        sent = JSON.parse(String(init.body))
        return new Response(JSON.stringify({ data: { id: "msg-1" } }), { status: 200 })
      },
      async () => {
        const r = await sendTelnyxWhatsAppMedia("+573001110030", kind, link, caption, filename)
        assert.equal(r.ok, true)
      }
    )
  } finally {
    if (savedProfile === undefined) delete process.env.TELNYX_MESSAGING_PROFILE_ID
    else process.env.TELNYX_MESSAGING_PROFILE_ID = savedProfile
  }
  return sent
}

test("a voice note goes out as an audio link marked voice, with no caption", async () => {
  const body = await mediaBody("audio", "https://example.test/nota.ogg", "esto se cae")
  assert.equal(body.whatsapp_message.type, "audio")
  assert.deepEqual(body.whatsapp_message.audio, {
    link: "https://example.test/nota.ogg",
    voice: true,
  })
  // WhatsApp has no caption on audio. It must not be sent — and the words must
  // not be quietly dropped either: lib/inbox/send-whatsapp.ts sends them as
  // their own message instead.
  assert.equal("caption" in body.whatsapp_message.audio, false)
  assert.equal("filename" in body.whatsapp_message.audio, false)
  // `voice` used to be deliberately absent here, on the grounds that Meta's
  // Cloud API has no such field. 18 December overturned that: audio does not
  // arrive by this number in ANY codec, while an image from the same bucket
  // does, so Telnyx is not merely passing the object through. It documents
  // `voice` as "true if voice message" and sets it in its own sample, and it
  // was the one documented input we withheld. See lib/integrations/telnyx.ts.
  assert.equal(body.whatsapp_message.audio.voice, true)
})

test("the profile id rides along, or Telnyx answers 10004", async () => {
  const body = await mediaBody("audio", "https://example.test/nota.ogg")
  assert.equal(body.messaging_profile_id, "profile-1")
  assert.equal(body.from, "+15550000000")
  assert.equal(body.to, "+573001110030")
})

test("a photo keeps its caption and a document its filename", async () => {
  const photo = await mediaBody("image", "https://example.test/bici.jpg", "La Colnago")
  assert.deepEqual(photo.whatsapp_message.image, {
    link: "https://example.test/bici.jpg",
    caption: "La Colnago",
  })

  const doc = await mediaBody("document", "https://example.test/c.pdf", "Cotización", "c.pdf")
  assert.equal(doc.whatsapp_message.document.filename, "c.pdf")
  assert.equal(doc.whatsapp_message.document.caption, "Cotización")

  const video = await mediaBody("video", "https://example.test/v.mp4", "Mira")
  assert.equal(video.whatsapp_message.video.caption, "Mira")
  assert.equal("filename" in video.whatsapp_message.video, false)
})
