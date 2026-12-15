// ---------------------------------------------------------------------------
// Tests for a message Telnyx accepted and then did not deliver (14-dic-2026:
// the bot's first answer to two new customers from an ad never arrived, and
// nobody knew). The message is marked, a temporary failure is resent once if
// the conversation has not moved on, and otherwise a person is told.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  LOOKUP_WAITS_MS,
  RESEND_DELAY_MS,
  UNDELIVERED_ALERT,
  recordDeliveryFailure,
  type DeliveryDeps,
  type SendFailedEvent,
} from "@/lib/whatsapp/delivery-failure"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"

// Made-up customer of the 305, new from an ad; made-up texts and ids.
const PHONE = "+573001110021"
const CONTACT = "contact-ad"
const BASE = Date.now()
const secondsAgo = (s: number) => new Date(BASE - s * 1000).toISOString()

const REPLY = "La Oiz H30 está en $12.900.000, con envío gratis. ¿Cuánto mides? Te mando una foto 👇"
const PHOTO = "https://example.test/oiz-h30.jpg"

const TITLES: Record<string, string> = {
  "40015": "Blocked as spam - internal",
  "40008": "Undeliverable",
  "20100": "Insufficient Funds",
}

function customerMessage(seconds: number, id: string, body = "Valor"): Row {
  return {
    contact_id: CONTACT,
    type: "whatsapp_message",
    direction: "inbound",
    body,
    channel_message_id: id,
    channel_metadata: { provider: "telnyx" },
    occurred_at: secondsAgo(seconds),
  }
}

/** The bot's answer to "Valor": text plus product photo, both through Telnyx. */
function botReply(): Row {
  return {
    id: "reply-1",
    contact_id: CONTACT,
    type: "whatsapp_message",
    direction: "outbound",
    body: REPLY,
    media_url: PHOTO,
    media_type: "image",
    channel_metadata: {
      ai_generated: true,
      answering: "wamid.valor",
      product_photo: "Oiz H30",
      provider: "telnyx",
      telnyx_ids: ["tx-text", "tx-photo"],
      telnyx_photo_id: "tx-photo",
    },
    occurred_at: secondsAgo(2),
  }
}

function failure(code: string, telnyxId = "tx-text"): SendFailedEvent {
  return {
    kind: "send_failed",
    telnyxId,
    recipient: PHONE,
    status: "delivery_failed",
    code,
    title: TITLES[code] ?? "",
    detail: "",
  }
}

function harness(opts: { withReply?: boolean } = {}) {
  const db = new FakeSupabase({
    crm_app_settings: [],
    crm_contacts: [
      { id: CONTACT, first_name: "Andrés", whatsapp_phone: PHONE, ai_enabled: true, ai_paused_at: null },
    ],
    crm_interactions: [
      customerMessage(36, "wamid.saludo", "Hola, vi el anuncio"),
      customerMessage(30, "wamid.valor"),
      ...(opts.withReply === false ? [] : [botReply()]),
    ],
  })
  const sends: { kind: string; to: string; content: string; provider?: string }[] = []
  const alerts: { kind: string; detail: string; subject?: string }[] = []
  const sleeps: number[] = []
  let onSleep: (n: number) => void = () => {}
  const deps: DeliveryDeps = {
    sleep: async (ms) => {
      sleeps.push(ms)
      onSleep(sleeps.length)
    },
    sendText: async (to, text, options) => {
      sends.push({ kind: "text", to, content: text, provider: options?.provider })
      return { ok: true, messageId: `tx-resend-${sends.length}` }
    },
    sendMedia: async (to, kind, link, _caption, _filename, options) => {
      sends.push({ kind, to, content: link, provider: options?.provider })
      return { ok: true, messageId: `tx-resend-${sends.length}` }
    },
    alert: async (kind, detail, o) => {
      alerts.push({ kind, detail, subject: o?.subject })
    },
    now: () => new Date(),
  }
  const reply = () => db.table("crm_interactions").find((r) => r.id === "reply-1")!
  const whenSleeping = (fn: (n: number) => void) => {
    onSleep = fn
  }
  return { db, deps, sends, alerts, sleeps, reply, whenSleeping }
}

test("Telnyx's spam filter (40015) on the bot's reply: marked, not resent, a person told", async () => {
  const h = harness()

  const outcome = await recordDeliveryFailure(h.db.client, failure("40015"), h.deps)

  assert.equal(outcome, "alerted")
  const failed = h.reply().channel_metadata.delivery_failed
  assert.equal(failed.code, "40015")
  assert.equal(failed.part, "message")
  assert.equal(failed.telnyx_id, "tx-text")
  assert.equal(h.sends.length, 0)
  assert.deepEqual(h.sleeps, [], "no waiting: the same text would be blocked again")
  assert.equal(h.alerts.length, 1)
  assert.equal(h.alerts[0].kind, UNDELIVERED_ALERT)
  assert.equal(h.alerts[0].subject, CONTACT, "debounced per customer, not per kind")
  assert.match(h.alerts[0].detail, /^La respuesta del bot no le llegó a Andrés \(.*\/contacts\/contact-ad\)/)
  assert.match(h.alerts[0].detail, /filtro de spam \(40015/)
  assert.match(h.alerts[0].detail, /Escríbele desde el celular/)
})

test("two customers blocked in a row: each one gets their own alert", async () => {
  const h = harness()
  h.db.table("crm_contacts").push({
    id: "contact-2",
    first_name: "Laura",
    whatsapp_phone: "+573001110022",
    ai_enabled: true,
    ai_paused_at: null,
  })
  h.db.table("crm_interactions").push({
    ...botReply(),
    id: "reply-2",
    contact_id: "contact-2",
    channel_metadata: { ai_generated: true, provider: "telnyx", telnyx_ids: ["tx-other"] },
  })

  await recordDeliveryFailure(h.db.client, failure("40015"), h.deps)
  await recordDeliveryFailure(h.db.client, failure("40015", "tx-other"), h.deps)

  assert.deepEqual(
    h.alerts.map((a) => a.subject),
    [CONTACT, "contact-2"]
  )
})

test("the report arrives before the row is saved: found on a second look", async () => {
  const h = harness({ withReply: false })
  h.whenSleeping((n) => {
    if (n === 1) h.db.table("crm_interactions").push(botReply())
  })

  const outcome = await recordDeliveryFailure(h.db.client, failure("40015"), h.deps)

  assert.equal(outcome, "alerted")
  assert.deepEqual(h.sleeps, [LOOKUP_WAITS_MS[0]])
  assert.equal(h.reply().channel_metadata.delivery_failed.code, "40015")
})

test("WhatsApp's 40008: resent once after a pause, and never a third time", async () => {
  const h = harness()

  const outcome = await recordDeliveryFailure(h.db.client, failure("40008"), h.deps)

  assert.equal(outcome, "resent")
  assert.deepEqual(h.sleeps, [RESEND_DELAY_MS])
  assert.deepEqual(h.sends, [{ kind: "text", to: PHONE, content: REPLY, provider: "telnyx" }])
  assert.equal(h.alerts.length, 0)
  const meta = h.reply().channel_metadata
  assert.equal(meta.delivery_failed, undefined, "no longer shown as not delivered")
  assert.equal(meta.delivery_resent.code, "40008")
  assert.deepEqual(meta.telnyx_ids, ["tx-text", "tx-photo", "tx-resend-1"])

  // The resend fails too: no third try, and a person is told.
  const again = await recordDeliveryFailure(h.db.client, failure("40008", "tx-resend-1"), h.deps)
  assert.equal(again, "alerted")
  assert.equal(h.sends.length, 1)
  assert.equal(h.reply().channel_metadata.delivery_failed.code, "40008")
  assert.equal(h.alerts.length, 1)
  assert.match(h.alerts[0].detail, /ya se había reenviado una vez/)
})

test("only the photo failed (40008): the photo is resent, not the text", async () => {
  const h = harness()

  const outcome = await recordDeliveryFailure(h.db.client, failure("40008", "tx-photo"), h.deps)

  assert.equal(outcome, "resent")
  assert.deepEqual(h.sends, [{ kind: "image", to: PHONE, content: PHOTO, provider: "telnyx" }])
  assert.equal(h.reply().channel_metadata.delivery_resent.part, "photo")
})

test("40008, but the customer wrote again meanwhile: not resent, left to the bot", async () => {
  const h = harness()
  h.whenSleeping(() => {
    h.db.table("crm_interactions").push(customerMessage(0, "wamid.precio", "Precio"))
  })

  const outcome = await recordDeliveryFailure(h.db.client, failure("40008"), h.deps)

  assert.equal(outcome, "left_to_bot")
  assert.equal(h.sends.length, 0)
  assert.equal(h.alerts.length, 0)
  // What the bot's next answer reads: this one did not arrive.
  assert.equal(h.reply().channel_metadata.delivery_failed.code, "40008")
})

test("40008, but a person answered from the shop phone meanwhile: not resent, a person told", async () => {
  const h = harness()
  h.whenSleeping(() => {
    const contact = h.db.table("crm_contacts")[0]
    contact.ai_enabled = false
    contact.ai_paused_at = new Date().toISOString()
  })

  const outcome = await recordDeliveryFailure(h.db.client, failure("40008"), h.deps)

  assert.equal(outcome, "alerted")
  assert.equal(h.sends.length, 0)
  assert.match(h.alerts[0].detail, /WhatsApp no lo entregó \(40008/)
})

test("the same report twice: recorded once, one alert", async () => {
  const h = harness()

  await recordDeliveryFailure(h.db.client, failure("40015"), h.deps)
  const second = await recordDeliveryFailure(h.db.client, failure("40015"), h.deps)

  assert.equal(second, "duplicate")
  assert.equal(h.alerts.length, 1)
})

test("a message typed in the CRM inbox is never resent: the team is told", async () => {
  const h = harness({ withReply: false })
  h.db.table("crm_interactions").push({
    id: "inbox-1",
    contact_id: CONTACT,
    type: "whatsapp_message",
    direction: "outbound",
    body: "Sí, la tenemos en talla M",
    team_member_id: "team-1",
    channel_metadata: { sent_by: "team-1", provider: "telnyx", telnyx_ids: ["tx-inbox"] },
    occurred_at: secondsAgo(1),
  })

  const outcome = await recordDeliveryFailure(h.db.client, failure("40008", "tx-inbox"), h.deps)

  assert.equal(outcome, "alerted")
  assert.equal(h.sends.length, 0)
  assert.match(h.alerts[0].detail, /^El mensaje que se mandó desde el CRM no le llegó a Andrés/)
})

test("no balance (20100): one alert for the channel, the message still marked", async () => {
  const h = harness()

  const outcome = await recordDeliveryFailure(h.db.client, failure("20100"), h.deps)

  assert.equal(outcome, "channel_alert")
  assert.equal(h.sends.length, 0)
  assert.match(h.alerts[0].kind, /saldo/)
  assert.equal(h.alerts[0].subject, undefined, "one alert for the channel, not per customer")
  assert.equal(h.reply().channel_metadata.delivery_failed.code, "20100")
})

test("a report for a message the CRM cannot find: a person is still told", async () => {
  const h = harness({ withReply: false })

  const outcome = await recordDeliveryFailure(h.db.client, failure("40015", "tx-unknown"), h.deps)

  assert.equal(outcome, "not_found")
  assert.deepEqual(h.sleeps, LOOKUP_WAITS_MS)
  assert.equal(h.alerts.length, 1)
  assert.equal(h.alerts[0].subject, PHONE)
  assert.match(h.alerts[0].detail, /no se encontró en la conversación/)
})
