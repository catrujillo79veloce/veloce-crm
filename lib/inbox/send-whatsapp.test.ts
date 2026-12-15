// ---------------------------------------------------------------------------
// Tests for a WhatsApp message sent from the CRM inbox: right number, nothing
// sent once the window is closed, and the bot paused on every copy.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { sendInboxWhatsApp, type InboxWhatsAppDeps } from "@/lib/inbox/send-whatsapp"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"

// Made-up customer; their first message to the 305 created two contacts.
const PHONE = "+573001110007"
const COPY_A = { id: "copy-a", whatsapp_phone: PHONE }
const COPY_B = { id: "copy-b", whatsapp_phone: "573001110007" }

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()

function fromCustomer(contactId: string, hours: number, provider?: "telnyx"): Row {
  return {
    contact_id: contactId,
    type: "whatsapp_message",
    direction: "inbound",
    body: "¿La tienen en talla M?",
    occurred_at: hoursAgo(hours),
    channel_metadata: provider ? { provider } : {},
  }
}

function harness(messages: Row[]) {
  const db = new FakeSupabase({
    crm_contacts: [COPY_A, COPY_B].map((c) => ({ ...c, ai_enabled: true, ai_paused_at: null })),
    crm_interactions: messages,
  })
  const texts: { to: string; provider?: string }[] = []
  const media: { to: string; kind: string; provider?: string }[] = []
  const deps: InboxWhatsAppDeps = {
    admin: db.client,
    db: db.client,
    sendText: async (to, _text, options) => {
      texts.push({ to, provider: options?.provider })
      return { ok: true }
    },
    sendMedia: async (to, kind, _link, _caption, _filename, options) => {
      media.push({ to, kind, provider: options?.provider })
      return { ok: true }
    },
  }
  const outbound = () =>
    db.table("crm_interactions").filter((r) => r.direction === "outbound")
  const contact = (id: string) => db.table("crm_contacts").find((c) => c.id === id)!
  return { db, deps, texts, media, outbound, contact }
}

test("window closed: refused (409), nothing sent, saved or paused", async () => {
  const { deps, texts, media, outbound, contact } = harness([fromCustomer(COPY_B.id, 30, "telnyx")])

  const result = await sendInboxWhatsApp(deps, {
    contact: COPY_A,
    teamMemberId: "team-1",
    text: "Hola, ¿sigues interesado?",
  })

  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.status, 409)
  assert.equal(!result.ok && result.errorCode, "window_closed")
  assert.equal(texts.length + media.length, 0)
  assert.equal(outbound().length, 0)
  assert.equal(contact(COPY_A.id).ai_enabled, true)
  assert.equal(contact(COPY_B.id).ai_enabled, true)
})

test("open on the 305 (via the other copy): sent by the 305, saved, both copies paused", async () => {
  const { deps, texts, outbound, contact } = harness([
    fromCustomer(COPY_A.id, 40),
    fromCustomer(COPY_B.id, 2, "telnyx"),
  ])

  const result = await sendInboxWhatsApp(deps, {
    contact: COPY_A,
    teamMemberId: "team-1",
    text: "Sí, hay talla M.",
  })

  assert.deepEqual(result, { ok: true, provider: "telnyx" })
  assert.deepEqual(texts, [{ to: "573001110007", provider: "telnyx" }])
  assert.equal(outbound().length, 1)
  assert.equal(outbound()[0].contact_id, COPY_A.id)
  assert.equal(outbound()[0].team_member_id, "team-1")
  assert.equal(outbound()[0].channel_metadata.provider, "telnyx")
  for (const id of [COPY_A.id, COPY_B.id]) {
    assert.equal(contact(id).ai_enabled, false, id)
    assert.ok(contact(id).ai_paused_at, id)
  }
})

test("a message sent by the 305 keeps Telnyx's id, to learn later if it never arrived", async () => {
  const { deps, outbound } = harness([fromCustomer(COPY_A.id, 1, "telnyx")])
  deps.sendText = async () => ({ ok: true, messageId: "tx-inbox-1" })

  await sendInboxWhatsApp(deps, { contact: COPY_A, teamMemberId: "team-1", text: "Hola" })

  assert.deepEqual(outbound()[0].channel_metadata.telnyx_ids, ["tx-inbox-1"])
})

test("a voice note goes out on the old number when that is the customer's", async () => {
  const { deps, media, outbound } = harness([fromCustomer(COPY_A.id, 3)])

  const result = await sendInboxWhatsApp(deps, {
    contact: COPY_A,
    teamMemberId: "team-1",
    text: "",
    media: { url: "https://example.test/nota.m4a", kind: "audio", mime: "audio/mp4" },
  })

  assert.deepEqual(result, { ok: true, provider: "meta" })
  assert.deepEqual(media, [{ to: "573001110007", kind: "audio", provider: "meta" }])
  assert.equal(outbound()[0].media_type, "audio")
})

test("a failed send is reported (502) and nothing is saved or paused", async () => {
  const { deps, outbound, contact } = harness([fromCustomer(COPY_A.id, 1, "telnyx")])
  deps.sendText = async () => ({ ok: false, error: "Telnyx dijo que no", errorCode: 40008 })

  const result = await sendInboxWhatsApp(deps, {
    contact: COPY_A,
    teamMemberId: "team-1",
    text: "Hola",
  })

  assert.deepEqual(result, {
    ok: false,
    status: 502,
    error: "Telnyx dijo que no",
    errorCode: 40008,
  })
  assert.equal(outbound().length, 0)
  assert.equal(contact(COPY_A.id).ai_enabled, true)
})
