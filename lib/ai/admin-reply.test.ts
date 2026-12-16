// ---------------------------------------------------------------------------
// Tests for an operator's swipe-reply to an alert, forwarded to a WhatsApp
// customer: it goes out on the customer's number, or not at all, and then
// the bot is paused on every copy of that customer.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { handleAdminReply } from "@/lib/ai/escalation"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"

// Made-up numbers.
const OPERATOR = "573000000009"
const CUSTOMER_PHONE = "+573001110008"

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()

function harness(lastCustomerMessage: Row) {
  const db = new FakeSupabase({
    crm_admin_alerts: [{ wa_message_id: "wamid.alert-1", contact_id: "c1", channel: "whatsapp" }],
    crm_contacts: [
      { id: "c1", first_name: "Ana", whatsapp_phone: CUSTOMER_PHONE, ai_enabled: true, ai_paused_at: null },
      // The same customer saved a second time (two first messages at once).
      { id: "c1-copy", first_name: "Ana", whatsapp_phone: "573001110008", ai_enabled: true, ai_paused_at: null },
    ],
    crm_interactions: [
      {
        contact_id: "c1",
        type: "whatsapp_message",
        direction: "inbound",
        body: "¿Me ayudas con la talla?",
        ...lastCustomerMessage,
      },
    ],
  })
  const sends: { to: string; text: string; provider?: string }[] = []
  const reply = () =>
    handleAdminReply({
      supabase: db.client,
      messageId: "wamid.operator-1",
      quotedMessageId: "wamid.alert-1",
      text: "Hola Ana, te recomiendo la M.",
      hasMedia: false,
      operatorPhone: OPERATOR,
      sendWhatsApp: async (to, text, options) => {
        sends.push({ to, text, provider: options?.provider })
        return { ok: true, messageId: `tx-${sends.length}` }
      },
    })
  const saved = () => db.table("crm_interactions").filter((r) => r.direction === "outbound")
  const botOn = () =>
    db.table("crm_contacts").map((c) => [c.id, c.ai_enabled, c.ai_paused_at !== null])
  return { reply, sends, saved, botOn }
}

test("window closed: the operator is told, the customer gets nothing", async () => {
  const { reply, sends, saved, botOn } = harness({
    occurred_at: hoursAgo(30),
    channel_metadata: { provider: "telnyx" },
  })

  assert.equal(await reply(), true)

  assert.equal(sends.length, 1)
  assert.equal(sends[0].to, OPERATOR)
  assert.match(sends[0].text, /No lo envié/)
  assert.equal(saved().length, 0)
  assert.deepEqual(botOn(), [
    ["c1", true, false],
    ["c1-copy", true, false],
  ])
})

test("window open on the 305: forwarded by the 305, bot paused on both copies, operator told", async () => {
  const { reply, sends, saved, botOn } = harness({
    occurred_at: hoursAgo(2),
    channel_metadata: { provider: "telnyx" },
  })

  assert.equal(await reply(), true)

  assert.deepEqual(
    sends.map((s) => [s.to, s.provider]),
    [
      [CUSTOMER_PHONE, "telnyx"],
      [OPERATOR, undefined],
    ]
  )
  assert.match(sends[1].text, /Enviado a Ana/)
  assert.equal(saved().length, 1)
  assert.equal(saved()[0].channel_metadata.provider, "telnyx")
  // Telnyx's id of the forwarded reply, to learn later if it never arrived.
  assert.deepEqual(saved()[0].channel_metadata.telnyx_ids, ["tx-1"])
  assert.equal(saved()[0].channel_metadata.via, "admin_whatsapp_reply")
  // Paused on a timer (with a time), not switched off, on both copies.
  assert.deepEqual(botOn(), [
    ["c1", false, true],
    ["c1-copy", false, true],
  ])
})
