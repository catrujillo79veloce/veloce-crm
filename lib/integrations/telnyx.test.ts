// ---------------------------------------------------------------------------
// Tests for the Telnyx transport: signature check and payload translation.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"

import {
  checkTelnyxHealth,
  parseTelnyxError,
  parseTelnyxWebhook,
  sendTelnyxWhatsAppText,
  verifyTelnyxSignature,
} from "@/lib/integrations/telnyx"
import { normalizePhone } from "@/lib/utils"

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
  assert.equal(event.echo.mediaKind, undefined, "a text echo carries no kind")
})

test("a voice note from the shop's phone says it was a voice note", () => {
  // Telnyx sends no media URL for an echo, so the kind is the only trace.
  // Without it the bot used to read "[audio enviado desde el celular]" as if
  // the asesor had typed those words.
  const event = parseTelnyxWebhook({
    data: {
      event_type: "message.echo",
      payload: {
        id: "tx-9",
        type: "WHATSAPP",
        direction: "outbound",
        origin: "whatsapp_business_app",
        from: { phone_number: "+573052451204" },
        to: "+573001112233",
        body: { type: "audio", foreign_id: "wamid.Y", audio: { id: "media-3" } },
      },
    },
  })
  assert.equal(event.kind, "echo")
  if (event.kind !== "echo") return
  assert.equal(event.echo.mediaKind, "audio")
  assert.equal(event.echo.text, "[audio enviado desde el celular]")
})

test("what the asesor typed with the photo comes through, not a placeholder", () => {
  // WhatsApp puts it in image.caption, never in text.body. Dropping it told
  // the bot it knew nothing about a message that carried a price.
  const event = parseTelnyxWebhook({
    data: {
      event_type: "message.echo",
      payload: {
        id: "tx-11",
        type: "WHATSAPP",
        direction: "outbound",
        origin: "whatsapp_business_app",
        from: { phone_number: "+573052451204" },
        to: "+573001112233",
        body: {
          type: "image",
          foreign_id: "wamid.C",
          image: { id: "media-5", caption: "Esta es la F7 talla 53, te la dejo en $21.900.000" },
        },
      },
    },
  })
  assert.equal(event.kind, "echo")
  if (event.kind !== "echo") return
  assert.equal(event.echo.text, "Esta es la F7 talla 53, te la dejo en $21.900.000")
  assert.equal(event.echo.mediaKind, "image", "and the bot still learns a photo went out")
})

test("a location or contact card from the phone is not saved blank", () => {
  // Neither has a key of its own in the webhook, so the old rule (look for a
  // media key) left the body empty and the message vanished from the thread.
  const event = parseTelnyxWebhook({
    data: {
      event_type: "message.echo",
      payload: {
        id: "tx-12",
        type: "WHATSAPP",
        direction: "outbound",
        origin: "whatsapp_business_app",
        from: { phone_number: "+573052451204" },
        to: "+573001112233",
        body: { type: "location", foreign_id: "wamid.D", location: { latitude: 6.2, longitude: -75.5 } },
      },
    },
  })
  assert.equal(event.kind, "echo")
  if (event.kind !== "echo") return
  assert.equal(event.echo.text, "[location enviado desde el celular]")
  assert.equal(event.echo.mediaKind, undefined, "not a file: nothing to record as media")
})

test("a photo from the shop's phone keeps its kind too", () => {
  const event = parseTelnyxWebhook({
    data: {
      event_type: "message.echo",
      payload: {
        id: "tx-10",
        type: "WHATSAPP",
        direction: "outbound",
        origin: "whatsapp_business_app",
        from: { phone_number: "+573052451204" },
        to: "+573001112233",
        body: { type: "image", foreign_id: "wamid.Z", image: { id: "media-4" } },
      },
    },
  })
  assert.equal(event.kind, "echo")
  if (event.kind !== "echo") return
  assert.equal(event.echo.mediaKind, "image")
})

// --- Customers who hide their number --------------------------------------
// Shapes as Telnyx really sends them (captured in production, December
// 2026; ids replaced). For such a customer body.from is empty and WhatsApp's
// user id sits in payload.from.phone_number and body.from_user_id.

const HIDDEN_ID = "CO.3312345678904523"

function realInbound(from: string, bodyFrom: string, fromUserId: string) {
  return {
    data: {
      event_type: "message.received",
      id: "evt-1",
      occurred_at: "2026-12-12T23:45:49.000+00:00",
      record_type: "event",
      payload: {
        autoresponse_type: null,
        body: {
          foreign_id: "wamid.HBgM",
          from: bodyFrom,
          from_user_id: fromUserId,
          id: "wamid.HBgM",
          text: { body: "Hola, ¿tienen la Oiz?" },
          timestamp: "1797119149",
          type: "text",
        },
        completed_at: null,
        cost: null,
        cost_breakdown: null,
        direction: "inbound",
        errors: [],
        from: { carrier: "", line_type: "", phone_number: from },
        id: "tx-hidden-1",
        is_spam: false,
        messaging_profile_id: "profile-1",
        organization_id: "org-1",
        received_at: "2026-12-12T23:45:49.000+00:00",
        record_type: "message",
        sent_at: null,
        tags: [],
        to: "+573052451204",
        type: "WHATSAPP",
        valid_until: null,
        webhook_failover_url: null,
        webhook_url: "https://crm.example/api/webhooks/telnyx",
      },
    },
    meta: { attempt: 1, delivered_to: "https://crm.example/api/webhooks/telnyx" },
  }
}

test("a customer who hides their number keeps WhatsApp's user id as address", () => {
  const event = parseTelnyxWebhook(realInbound(HIDDEN_ID, "", HIDDEN_ID))
  assert.equal(event.kind, "inbound")
  if (event.kind !== "inbound") return
  // Not "3312345678904523" (16 digits): that is what Telnyx rejected (40310).
  assert.equal(event.message.phone, HIDDEN_ID)
  assert.equal(normalizePhone(event.message.phone), HIDDEN_ID)
})

test("a customer with a visible number is still their phone, user id or not", () => {
  const event = parseTelnyxWebhook(realInbound("+573001112233", "+573001112233", HIDDEN_ID))
  assert.equal(event.kind, "inbound")
  if (event.kind !== "inbound") return
  assert.equal(event.message.phone, "573001112233")
  assert.equal(normalizePhone(event.message.phone), "+573001112233")
})

test("the shop's answer from the phone to a hidden-number customer keeps the id", () => {
  const event = parseTelnyxWebhook({
    data: {
      event_type: "message.echo",
      payload: {
        id: "tx-echo-1",
        type: "WHATSAPP",
        direction: "outbound",
        origin: "whatsapp_business_app",
        errors: [],
        from: { carrier: "", line_type: "", phone_number: "+573052451204" },
        to: HIDDEN_ID,
        body: {
          foreign_id: "wamid.ECHO",
          from: "+573052451204",
          to_user_id: HIDDEN_ID,
          text: { body: "Sí, en talla M" },
          timestamp: "1797119200",
          type: "text",
        },
      },
    },
  })
  assert.equal(event.kind, "echo")
  if (event.kind !== "echo") return
  assert.equal(event.echo.to, HIDDEN_ID)
})

test("a reply to a hidden-number customer goes to the user id, not to digits", async () => {
  const keys = ["TELNYX_API_KEY", "TELNYX_WHATSAPP_NUMBER", "TELNYX_MESSAGING_PROFILE_ID"]
  const saved = keys.map((k) => process.env[k])
  const realFetch = globalThis.fetch
  const sent: Record<string, unknown>[] = []
  process.env.TELNYX_API_KEY = "k"
  process.env.TELNYX_WHATSAPP_NUMBER = "+573052451204"
  process.env.TELNYX_MESSAGING_PROFILE_ID = "p1"
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ data: { id: "tx-out" } }), { status: 200 })
  }) as typeof fetch
  try {
    assert.equal((await sendTelnyxWhatsAppText(HIDDEN_ID, "Hola")).ok, true)
    assert.equal((await sendTelnyxWhatsAppText("573001112233", "Hola")).ok, true)
  } finally {
    globalThis.fetch = realFetch
    keys.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k]
      else process.env[k] = saved[i]
    })
  }
  assert.equal(sent[0].to, HIDDEN_ID)
  assert.equal(sent[1].to, "+573001112233")
  assert.equal(sent[0].from, "+573052451204")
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

// --- Knowing when Telnyx fails -------------------------------------------

test("a send error keeps Telnyx's code; without one, the HTTP status stands in", () => {
  const invalidTo = parseTelnyxError(
    JSON.stringify({
      errors: [
        {
          code: "40310",
          title: "Invalid 'to' address",
          detail: "The 'to' address should be a single valid number.",
        },
      ],
    }),
    400
  )
  assert.equal(invalidTo.errorCode, "40310")
  assert.match(invalidTo.error, /single valid number/)

  assert.equal(parseTelnyxError("<html>Unauthorized</html>", 401).errorCode, "http_401")
})

test("a message Telnyx accepted but could not deliver is reported", () => {
  const event = parseTelnyxWebhook({
    data: {
      event_type: "message.finalized",
      payload: {
        id: "tx-out-1",
        type: "WHATSAPP",
        direction: "outbound",
        to: [{ phone_number: "+573001112233", status: "delivery_failed" }],
        errors: [{ code: "20100", title: "Insufficient Funds" }],
      },
    },
  })
  assert.deepEqual(event, {
    kind: "send_failed",
    telnyxId: "tx-out-1",
    recipient: "+573001112233",
    status: "delivery_failed",
    code: "20100",
    title: "Insufficient Funds",
    detail: "",
  })
})

test("a failure keeps Telnyx's detail and its meta (Meta's error behind a 40008)", () => {
  // Shape of meta made up: Telnyx documents that it carries Meta's error,
  // not how. Whatever comes is kept as is.
  const metaError = { whatsapp_error_code: 131000, whatsapp_error_title: "Something went wrong" }
  const event = parseTelnyxWebhook({
    data: {
      event_type: "message.finalized",
      payload: {
        id: "tx-out-3",
        type: "WHATSAPP",
        direction: "outbound",
        to: [{ phone_number: "+573001112233", status: "delivery_failed" }],
        errors: [
          {
            code: "40008",
            title: "Undeliverable",
            detail: "The message could not be delivered by WhatsApp.",
            meta: metaError,
          },
        ],
      },
    },
  })
  assert.equal(event.kind, "send_failed")
  if (event.kind !== "send_failed") return
  assert.equal(event.title, "Undeliverable")
  assert.equal(event.detail, "The message could not be delivered by WhatsApp.")
  assert.deepEqual(event.meta, metaError)
})

test("a delivered message is not a failure", () => {
  const event = parseTelnyxWebhook({
    data: {
      event_type: "message.finalized",
      payload: {
        id: "tx-out-2",
        type: "WHATSAPP",
        to: [{ phone_number: "+573001112233", status: "delivered" }],
        errors: [],
      },
    },
  })
  assert.equal(event.kind, "ignored")
})

function fakeFetch(routes: Record<string, { status: number; body: unknown }>) {
  return async (url: string) => {
    const hit = Object.entries(routes).find(([path]) => url.endsWith(path))
    if (!hit) throw new Error(`unexpected ${url}`)
    return new Response(JSON.stringify(hit[1].body), { status: hit[1].status })
  }
}

function withTelnyxEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>) {
  const keys = ["TELNYX_API_KEY", "TELNYX_MESSAGING_PROFILE_ID"]
  const saved = keys.map((k) => process.env[k])
  for (const k of keys) {
    if (env[k] === undefined) delete process.env[k]
    else process.env[k] = env[k]
  }
  return fn().finally(() =>
    keys.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k]
      else process.env[k] = saved[i]
    })
  )
}

test("health: a working key, money and an enabled profile are all OK", async () => {
  const checks = await withTelnyxEnv(
    { TELNYX_API_KEY: "k", TELNYX_MESSAGING_PROFILE_ID: "p1" },
    () =>
      checkTelnyxHealth(
        fakeFetch({
          "/balance": {
            status: 200,
            body: { data: { balance: "12.50", available_credit: "12.50", currency: "USD" } },
          },
          "/messaging_profiles/p1": { status: 200, body: { data: { id: "p1", enabled: true } } },
        })
      )
  )
  assert.deepEqual(checks, {
    TELNYX_TEST: "OK",
    TELNYX_BALANCE: "OK (12.50 USD)",
    TELNYX_PROFILE: "OK",
  })
})

test("health: a revoked key, an empty account or a disabled profile fail", async () => {
  const badKey = await withTelnyxEnv(
    { TELNYX_API_KEY: "k", TELNYX_MESSAGING_PROFILE_ID: "p1" },
    () =>
      checkTelnyxHealth(
        fakeFetch({
          "/balance": {
            status: 401,
            body: { errors: [{ code: "20002", title: "API Key revoked" }] },
          },
          "/messaging_profiles/p1": {
            status: 401,
            body: { errors: [{ code: "20002", title: "API Key revoked" }] },
          },
        })
      )
  )
  assert.match(badKey.TELNYX_TEST, /^FAIL: .*revoked.*20002/)

  const broke = await withTelnyxEnv(
    { TELNYX_API_KEY: "k", TELNYX_MESSAGING_PROFILE_ID: "p1" },
    () =>
      checkTelnyxHealth(
        fakeFetch({
          "/balance": {
            status: 200,
            body: { data: { balance: "-0.40", available_credit: "-0.40", currency: "USD" } },
          },
          "/messaging_profiles/p1": { status: 200, body: { data: { enabled: false } } },
        })
      )
  )
  assert.match(broke.TELNYX_BALANCE, /^FAIL: sin saldo/)
  assert.equal(broke.TELNYX_PROFILE, "FAIL: perfil de mensajería desactivado")

  const noProfile = await withTelnyxEnv({ TELNYX_API_KEY: "k" }, () =>
    checkTelnyxHealth(
      fakeFetch({
        "/balance": {
          status: 200,
          body: { data: { available_credit: "5.00", currency: "USD" } },
        },
      })
    )
  )
  assert.equal(noProfile.TELNYX_PROFILE, "FAIL: falta TELNYX_MESSAGING_PROFILE_ID")

  const noKey = await withTelnyxEnv({}, () => checkTelnyxHealth(fakeFetch({})))
  assert.deepEqual(noKey, { TELNYX_TEST: "FAIL: falta TELNYX_API_KEY" })
})
