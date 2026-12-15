// ---------------------------------------------------------------------------
// Tests for a whole follow-up run: who gets one, from which number, and that a
// customer saved as two contacts gets at most one.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { runAutoFollowups, type FollowupDeps } from "@/lib/ai/auto-followup"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"

// 13-dic-2026, 9:00 a.m. in Bogotá: the morning run.
const NOW = new Date("2026-12-13T14:00:00Z")
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString()

// Made-up customer of the 305, saved twice: their first message created two
// contacts at the same moment, and the bot answered on both.
const COPY_A = "copy-a"
const COPY_B = "copy-b"

function contact(id: string, whatsapp_phone: string, extra: Row = {}): Row {
  return { id, whatsapp_phone, first_name: "Ana", ai_enabled: true, ai_paused_at: null, ...extra }
}

function message(contactId: string, direction: string, hours: number, meta: Row = {}): Row {
  return {
    contact_id: contactId,
    type: "whatsapp_message",
    direction,
    body: direction === "inbound" ? "Hola, info de la bici del anuncio" : "Claro, te cuento.",
    occurred_at: hoursAgo(hours),
    channel_metadata: meta,
  }
}

const fromCustomer = (id: string, hours: number, provider?: "telnyx") =>
  message(id, "inbound", hours, provider ? { provider } : {})
const fromBot = (id: string, hours: number, provider?: "telnyx") =>
  message(id, "outbound", hours, { ai_generated: true, ...(provider ? { provider } : {}) })
/** Typed on the shop phone (WhatsApp Business app), saved as an echo. */
const fromShopPhone = (id: string, hours: number) =>
  message(id, "outbound", hours, {
    via: "whatsapp_business_app",
    human_reply: true,
    provider: "telnyx",
  })

function duplicatedCustomer(extraB: Row = {}): { contacts: Row[]; messages: Row[] } {
  return {
    contacts: [
      contact(COPY_A, "+573001110004"),
      contact(COPY_B, "573001110004", extraB),
    ],
    messages: [
      fromCustomer(COPY_A, 18, "telnyx"),
      fromCustomer(COPY_B, 18, "telnyx"),
      fromBot(COPY_A, 17.98, "telnyx"),
      fromBot(COPY_B, 17.97, "telnyx"),
    ],
  }
}

function harness(contacts: Row[], messages: Row[]) {
  const db = new FakeSupabase({
    crm_app_settings: [],
    crm_contacts: contacts,
    crm_interactions: messages,
  })
  const sends: { to: string; provider?: string }[] = []
  const deps: FollowupDeps = {
    write: async () => "¿Pudiste mirar la bici? Si quieres te la separo.",
    sendWhatsApp: async (to, _text, options) => {
      sends.push({ to, provider: options?.provider })
      return { ok: true }
    },
    sendInstagram: async () => {
      throw new Error("no Instagram in these tests")
    },
    sendFacebook: async () => {
      throw new Error("no Messenger in these tests")
    },
    isOperator: async () => false,
  }
  const followups = () =>
    db.table("crm_interactions").filter((r) => r.channel_metadata?.followup === true)
  return { db, sends, deps, followups }
}

test("a customer saved as two contacts gets ONE follow-up, from the 305", async () => {
  const { contacts, messages } = duplicatedCustomer()
  const { db, sends, deps, followups } = harness(contacts, messages)

  const result = await runAutoFollowups(db.client, NOW, deps)

  assert.equal(result.sent, 1)
  assert.equal(sends.length, 1)
  assert.equal(sends[0].provider, "telnyx")
  assert.equal(followups().length, 1)
  assert.ok([COPY_A, COPY_B].includes(followups()[0].contact_id))

  // The next run (the evening one, say) does not write again.
  await runAutoFollowups(db.client, NOW, deps)
  assert.equal(sends.length, 1)
})

test("nobody gets one when a person wrote from the shop phone, on either copy", async () => {
  for (const copy of [COPY_A, COPY_B]) {
    const { contacts, messages } = duplicatedCustomer({
      // That person's 30-minute pause is long over: only the thread says it.
      ai_enabled: false,
      ai_paused_at: new Date(Date.now() - 17 * 3_600_000).toISOString(),
    })
    const { db, sends, deps } = harness(contacts, [...messages, fromShopPhone(copy, 17.9)])

    const result = await runAutoFollowups(db.client, NOW, deps)

    assert.equal(sends.length, 0, `echo on ${copy}`)
    assert.equal(result.skipped.human_wrote_last, 1, `echo on ${copy}`)
  }
})

test("nobody gets one when the bot is switched off on either copy", async () => {
  const { contacts, messages } = duplicatedCustomer({ ai_enabled: false, ai_paused_at: null })
  const { db, sends, deps } = harness(contacts, messages)

  const result = await runAutoFollowups(db.client, NOW, deps)

  assert.equal(sends.length, 0)
  assert.equal(result.skipped.contact_takeover, 1)
})

test("nobody gets one when the customer is marked 'no contactar', on either copy", async () => {
  for (const marked of ["a", "b"]) {
    const { contacts, messages } = duplicatedCustomer(marked === "b" ? { status: "do_not_contact" } : {})
    if (marked === "a") contacts[0].status = "do_not_contact"
    const { db, sends, deps, followups } = harness(contacts, messages)

    const result = await runAutoFollowups(db.client, NOW, deps)

    assert.equal(sends.length, 0, `marked on copy ${marked}`)
    assert.equal(followups().length, 0)
    assert.equal(result.skipped.do_not_contact, 1, `marked on copy ${marked}`)
  }
})

test("different customers each get theirs, each from their own number", async () => {
  const { db, sends, deps } = harness(
    [contact("shop", "+573001110005"), contact("old", "+573001110006")],
    [
      fromCustomer("shop", 12, "telnyx"),
      fromBot("shop", 11.9, "telnyx"),
      fromCustomer("old", 14),
      fromBot("old", 13.9),
    ]
  )

  const result = await runAutoFollowups(db.client, NOW, deps)

  assert.equal(result.sent, 2)
  assert.deepEqual(
    sends.map((s) => `${s.to} ${s.provider}`).sort(),
    ["+573001110005 telnyx", "+573001110006 meta"]
  )
})

test("a follow-up by the 305 keeps Telnyx's id and the message it follows up on", async () => {
  const { db, deps, followups } = harness(
    [contact("shop", "+573001110005")],
    [
      { ...fromCustomer("shop", 12, "telnyx"), channel_message_id: "wamid.shop-1" },
      fromBot("shop", 11.9, "telnyx"),
    ]
  )
  deps.sendWhatsApp = async () => ({ ok: true, messageId: "tx-followup-1" })

  await runAutoFollowups(db.client, NOW, deps)

  const meta = followups()[0].channel_metadata
  assert.deepEqual(meta.telnyx_ids, ["tx-followup-1"])
  // If WhatsApp does not deliver it, it is resent only while this is still
  // the customer's newest message.
  assert.equal(meta.answering, "wamid.shop-1")
})

test("a follow-up saved on one copy counts for the other (7-day cooldown)", async () => {
  // Three days ago the customer got a follow-up on copy B. Now they wrote on
  // copy A, the bot answered, and they went quiet again.
  const { db, sends, deps } = harness(
    [contact(COPY_A, "+573001110004"), contact(COPY_B, "573001110004")],
    [
      fromCustomer(COPY_B, 80, "telnyx"),
      message(COPY_B, "outbound", 72, { ai_generated: true, followup: true, provider: "telnyx" }),
      fromCustomer(COPY_A, 12, "telnyx"),
      fromBot(COPY_A, 11.9, "telnyx"),
    ]
  )

  const result = await runAutoFollowups(db.client, NOW, deps)

  assert.equal(sends.length, 0)
  assert.equal(result.skipped.cooldown, 1)
})

test("Instagram: the follow-up goes out on Instagram and is saved there", async () => {
  const { db, sends, deps, followups } = harness(
    [{ ...contact("ig-customer", ""), whatsapp_phone: null, instagram_id: "ig-1001" }],
    [
      { ...fromCustomer("ig-customer", 12), type: "instagram_message" },
      { ...fromBot("ig-customer", 11.9), type: "instagram_message" },
    ]
  )
  const instagram: string[] = []
  deps.sendInstagram = async (to) => {
    instagram.push(to)
    return { ok: true }
  }

  const result = await runAutoFollowups(db.client, NOW, deps)

  assert.equal(result.sent, 1)
  assert.deepEqual(instagram, ["ig-1001"])
  assert.equal(sends.length, 0) // nothing on WhatsApp
  assert.equal(followups().length, 1)
  assert.equal(followups()[0].type, "instagram_message")
  assert.equal(followups()[0].channel_metadata.provider, undefined)
})
