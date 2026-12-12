// ---------------------------------------------------------------------------
// Tests for the temporary Telnyx identity capture.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { buildTelnyxCapture, isE164 } from "@/lib/integrations/telnyx-capture"

const SECRET_TEXT = "mi cedula es 123 y vivo en la calle 10"

test("only a real phone counts as E.164", () => {
  assert.equal(isE164("+573001112233"), true)
  assert.equal(isE164("573001112233"), true)
  assert.equal(isE164("CO.3312345678904523"), false) // business-scoped id
  assert.equal(isE164("3312345678904523"), false) // 16 digits
  assert.equal(isE164(""), false)
})

test("a sender without a valid phone is captured: identity kept, text never", () => {
  const capture = buildTelnyxCapture({
    data: {
      event_type: "message.received",
      payload: {
        id: "tx-1",
        type: "WHATSAPP",
        from: { phone_number: "CO.3312345678904523", carrier: "", line_type: "" },
        to: "+573052451204",
        body: {
          type: "text",
          from: "",
          from_user_id: "CO.3312345678904523",
          profile: { name: "Ana Pérez", username: "@ana" },
          text: { body: SECRET_TEXT },
        },
      },
    },
  })
  assert.ok(capture)
  assert.equal(capture.reason, "invalid_from")
  assert.equal(capture.identity["data.payload.from.phone_number"], "CO.3312345678904523")
  assert.equal(capture.identity["data.payload.body.from_user_id"], "CO.3312345678904523")
  assert.equal(capture.identity["data.payload.body.profile.name"], "Ana Pérez")
  assert.equal(capture.identity["data.payload.body.profile.username"], "@ana")
  assert.ok(capture.keys.includes("data.payload.body.text.body"))
  assert.ok(!JSON.stringify(capture).includes("cedula"))
})

test("media, captions, ads and shared contact cards contribute keys only", () => {
  const capture = buildTelnyxCapture({
    data: {
      event_type: "message.received",
      payload: {
        type: "WHATSAPP",
        from: { phone_number: "+573001112233" },
        body: {
          type: "contacts",
          contacts: [{ name: { formatted_name: "Tercero" }, phones: [{ phone: "+571" }] }],
          image: { caption: SECRET_TEXT, url: "https://x" },
          referral: { headline: "Anuncio", body: "Orbea" },
          context: { from: "+573052451204", id: "wamid.X" },
        },
      },
    },
  })
  assert.ok(capture)
  assert.equal(capture.reason, "sample")
  const json = JSON.stringify(capture.identity)
  assert.ok(!json.includes("Tercero"))
  assert.ok(!json.includes("cedula"))
  assert.ok(!json.includes("Anuncio"))
  assert.equal(capture.identity["data.payload.body.context.from"], undefined)
  assert.ok(capture.keys.includes("data.payload.body.contacts[0].name.formatted_name"))
})

test("contacts next to a text message describe the sender and are kept", () => {
  const capture = buildTelnyxCapture({
    data: {
      event_type: "message.received",
      payload: {
        type: "WHATSAPP",
        from: { phone_number: "+573001112233" },
        body: {
          type: "text",
          contacts: [{ profile: { name: "Ana" }, wa_id: "573001112233" }],
          text: { body: SECRET_TEXT },
        },
      },
    },
  })
  assert.equal(capture?.identity["data.payload.body.contacts[0].profile.name"], "Ana")
  assert.equal(capture?.identity["data.payload.body.contacts[0].wa_id"], "573001112233")
})

test("echoes are captured only when the recipient is not a valid phone", () => {
  const echo = (to: string) =>
    buildTelnyxCapture({
      data: {
        event_type: "message.echo",
        payload: {
          type: "WHATSAPP",
          from: { phone_number: "+573052451204" },
          to,
          body: { type: "text", from_user_id: "CO.3312345678904523", text: { body: SECRET_TEXT } },
        },
      },
    })
  assert.equal(echo("+573001112233"), null)
  const odd = echo("CO.3312345678904523")
  assert.equal(odd?.reason, "invalid_echo_to")
  assert.equal(odd?.identity["data.payload.to"], "CO.3312345678904523")
  assert.ok(!JSON.stringify(odd).includes("cedula"))
})

// Meta's original webhook, as the account-level event may carry it.
function wabaEvent(value: Record<string, unknown>) {
  return {
    data: {
      event_type: "whatsapp.messages",
      payload: {
        object: "whatsapp_business_account",
        entry: [{ id: "WABA", changes: [{ field: "messages", value }] }],
      },
    },
  }
}

test("account-level message events keep the sender's profile name, never the text", () => {
  const capture = buildTelnyxCapture(
    wabaEvent({
      messaging_product: "whatsapp",
      metadata: { display_phone_number: "573052451204", phone_number_id: "1" },
      contacts: [{ profile: { name: "Ana Pérez" }, wa_id: "573001112233", user_id: "CO.3312345678904523" }],
      messages: [
        {
          from: "573001112233",
          id: "wamid.X",
          type: "contacts",
          text: { body: SECRET_TEXT },
          contacts: [{ name: { formatted_name: "Tercero" } }],
        },
      ],
    })
  )
  assert.ok(capture)
  assert.equal(capture.reason, "waba_messages")
  const base = "data.payload.entry[0].changes[0].value"
  assert.equal(capture.identity[`${base}.contacts[0].profile.name`], "Ana Pérez")
  assert.equal(capture.identity[`${base}.contacts[0].wa_id`], "573001112233")
  assert.equal(capture.identity[`${base}.contacts[0].user_id`], "CO.3312345678904523")
  assert.equal(capture.identity[`${base}.messages[0].from`], "573001112233")
  const json = JSON.stringify(capture)
  assert.ok(!json.includes("cedula"))
  assert.ok(!json.includes("Tercero"))
})

test("account-level delivery statuses are not captured", () => {
  assert.equal(
    buildTelnyxCapture(
      wabaEvent({ statuses: [{ id: "wamid.X", status: "delivered", recipient_id: "573001112233" }] })
    ),
    null
  )
})

test("status events and other channels are not captured", () => {
  assert.equal(
    buildTelnyxCapture({ data: { event_type: "message.finalized", payload: { type: "WHATSAPP" } } }),
    null
  )
  assert.equal(
    buildTelnyxCapture({ data: { event_type: "message.received", payload: { type: "SMS" } } }),
    null
  )
})
