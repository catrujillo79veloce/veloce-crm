// ---------------------------------------------------------------------------
// Tests for an operator's swipe-reply to an alert, forwarded to a WhatsApp
// customer: it goes out on the customer's number, or not at all.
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
    crm_contacts: [{ id: "c1", first_name: "Ana", whatsapp_phone: CUSTOMER_PHONE }],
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
        return { ok: true }
      },
    })
  const saved = () => db.table("crm_interactions").filter((r) => r.direction === "outbound")
  return { reply, sends, saved }
}

test("window closed: the operator is told, the customer gets nothing", async () => {
  const { reply, sends, saved } = harness({
    occurred_at: hoursAgo(30),
    channel_metadata: { provider: "telnyx" },
  })

  assert.equal(await reply(), true)

  assert.equal(sends.length, 1)
  assert.equal(sends[0].to, OPERATOR)
  assert.match(sends[0].text, /No lo envié/)
  assert.equal(saved().length, 0)
})

test("window open on the 305: forwarded by the 305, then confirmed to the operator", async () => {
  const { reply, sends, saved } = harness({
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
})
