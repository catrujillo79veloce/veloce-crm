// ---------------------------------------------------------------------------
// Tests for the Telnyx transport: signature check and payload translation.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"

import { parseTelnyxWebhook, verifyTelnyxSignature } from "@/lib/integrations/telnyx"

function signedRequest(rawBody: string, at: Date) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
  const timestamp = String(Math.floor(at.getTime() / 1000))
  const signature = crypto
    .sign(null, Buffer.from(`${timestamp}|${rawBody}`), privateKey)
    .toString("base64")
  // Telnyx publishes the raw 32-byte key, base64-encoded.
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32)
  return { timestamp, signature, publicKey: raw.toString("base64") }
}

test("a correctly signed, recent webhook is accepted", () => {
  const now = new Date("2026-12-07T15:00:00Z")
  const rawBody = '{"data":{"event_type":"message.received"}}'
  const req = signedRequest(rawBody, now)
  assert.equal(verifyTelnyxSignature({ rawBody, ...req, now }), true)
})

test("a tampered body, a stale timestamp or a missing key is rejected", () => {
  const now = new Date("2026-12-07T15:00:00Z")
  const rawBody = '{"data":{"event_type":"message.received"}}'
  const req = signedRequest(rawBody, now)
  assert.equal(verifyTelnyxSignature({ rawBody: rawBody + " ", ...req, now }), false)
  assert.equal(
    verifyTelnyxSignature({ rawBody, ...req, now: new Date("2026-12-07T15:10:00Z") }),
    false
  )
  assert.equal(
    verifyTelnyxSignature({ rawBody, ...req, publicKey: undefined, now }),
    false
  )
  assert.equal(
    verifyTelnyxSignature({ rawBody, ...req, signature: "no-es-base64-valido", now }),
    false
  )
})

test("a customer's text becomes a pipeline message on the telnyx transport", () => {
  const event = parseTelnyxWebhook({
    data: {
      event_type: "message.received",
      occurred_at: "2026-12-07T15:00:00Z",
      payload: {
        id: "tx-1",
        type: "WHATSAPP",
        direction: "inbound",
        from: { phone_number: "+573001112233" },
        to: [{ phone_number: "+573052451204" }],
        body: {
          type: "text",
          timestamp: "1796655600",
          text: { body: "Hola, precio de la Oiz?" },
          context: { id: "wamid.ALERTA" },
          referral: { source_type: "ad", headline: "Veloce", body: "Orbea Oiz H30" },
        },
      },
    },
  })
  assert.equal(event.kind, "inbound")
  if (event.kind !== "inbound") return
  assert.equal(event.message.phone, "573001112233")
  assert.equal(event.message.message, "Hola, precio de la Oiz?")
  assert.equal(event.message.messageId, "tx-1")
  assert.equal(event.message.timestamp, "1796655600")
  assert.equal(event.message.quotedMessageId, "wamid.ALERTA")
  assert.equal(event.message.referral?.body, "Orbea Oiz H30")
  assert.equal(event.message.provider, "telnyx")
})

test("a voice note carries a download URL", () => {
  const event = parseTelnyxWebhook({
    data: {
      event_type: "message.received",
      payload: {
        id: "tx-2",
        type: "WHATSAPP",
        from: { phone_number: "+573001112233" },
        to: "+573052451204",
        body: { type: "audio", audio: { id: "media-9", mime_type: "audio/ogg" } },
      },
    },
  })
  assert.equal(event.kind, "inbound")
  if (event.kind !== "inbound") return
  assert.equal(event.message.media?.kind, "audio")
  assert.equal(
    event.message.media?.url,
    "https://api.telnyx.com/v2/whatsapp/media/%2B573052451204/media-9"
  )
})

test("a message typed on the shop's phone is an echo, not a customer message", () => {
  const event = parseTelnyxWebhook({
    data: {
      event_type: "message.echo",
      payload: {
        id: "tx-3",
        type: "WHATSAPP",
        direction: "outbound",
        origin: "whatsapp_business_app",
        from: { phone_number: "+573052451204" },
        to: "+573001112233",
        body: { type: "text", foreign_id: "wamid.X", text: { body: "Si hay talla 53" } },
      },
    },
  })
  assert.deepEqual(event.kind, "echo")
  if (event.kind !== "echo") return
  assert.equal(event.echo.to, "+573001112233")
  assert.equal(event.echo.text, "Si hay talla 53")
  assert.equal(event.echo.messageId, "tx-3")
})

test("SMS, edits and unknown events are ignored", () => {
  assert.equal(
    parseTelnyxWebhook({ data: { event_type: "message.received", payload: { type: "SMS" } } }).kind,
    "ignored"
  )
  assert.equal(
    parseTelnyxWebhook({
      data: {
        event_type: "message.received",
        payload: { id: "a", type: "WHATSAPP", from: { phone_number: "+57300" }, body: { type: "revoke" } },
      },
    }).kind,
    "ignored"
  )
  assert.equal(parseTelnyxWebhook({}).kind, "ignored")
})
