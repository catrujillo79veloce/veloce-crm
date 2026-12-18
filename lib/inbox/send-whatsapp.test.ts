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

// ---------------------------------------------------------------------------
// Words typed alongside a voice note. WhatsApp has no caption on audio, so
// until 17 December those words were handed over as one and dropped by both
// Meta and Telnyx — while the CRM saved them anyway, so the operator read in
// the thread something the customer never got.
// ---------------------------------------------------------------------------

/** Like harness(), but keeps the caption each send was given. */
function captioned(messages: Row[]) {
  const h = harness(messages)
  const sent: { kind: string; caption?: string }[] = []
  h.deps.sendText = async (_to, text) => {
    sent.push({ kind: "text", caption: text })
    return { ok: true, messageId: `tx-${sent.length}` }
  }
  h.deps.sendMedia = async (_to, kind, _link, caption) => {
    sent.push({ kind, caption })
    return { ok: true, messageId: `tx-${sent.length}` }
  }
  return { ...h, sent }
}

const VOICE = { url: "https://example.test/nota.ogg", kind: "audio" as const, mime: "audio/ogg" }

test("text typed with a voice note is sent as its own message, not as a caption", async () => {
  const { deps, sent, outbound } = captioned([fromCustomer(COPY_A.id, 1, "telnyx")])

  const result = await sendInboxWhatsApp(deps, {
    contact: COPY_A,
    teamMemberId: "team-1",
    text: "Te mandé la nota con el precio",
    media: VOICE,
  })

  assert.deepEqual(result, { ok: true, provider: "telnyx" })
  // Text first: if it fails nothing else has gone out, so retrying is clean.
  assert.deepEqual(sent, [
    { kind: "text", caption: "Te mandé la nota con el precio" },
    { kind: "audio", caption: undefined },
  ])

  // Two rows, the way the customer sees it: a line and then a voice note.
  const rows = outbound()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].body, "Te mandé la nota con el precio")
  assert.equal(rows[0].media_url, null)
  assert.equal(rows[1].body, "")
  assert.equal(rows[1].media_type, "audio")
  // Each row carries its own Telnyx id, so a later "not delivered" marks the
  // right one.
  assert.deepEqual(rows[0].channel_metadata.telnyx_ids, ["tx-1"])
  assert.deepEqual(rows[1].channel_metadata.telnyx_ids, ["tx-2"])
})

test("a voice note with nothing typed is still a single message", async () => {
  const { deps, sent, outbound } = captioned([fromCustomer(COPY_A.id, 1, "telnyx")])

  await sendInboxWhatsApp(deps, {
    contact: COPY_A,
    teamMemberId: "team-1",
    text: "   ",
    media: VOICE,
  })

  assert.deepEqual(sent, [{ kind: "audio", caption: undefined }])
  assert.equal(outbound().length, 1)
})

test("a photo still carries the typed text as its caption", async () => {
  const { deps, sent, outbound } = captioned([fromCustomer(COPY_A.id, 1, "telnyx")])

  await sendInboxWhatsApp(deps, {
    contact: COPY_A,
    teamMemberId: "team-1",
    text: "La Colnago en talla M",
    media: { url: "https://example.test/bici.jpg", kind: "image", mime: "image/jpeg" },
  })

  assert.deepEqual(sent, [{ kind: "image", caption: "La Colnago en talla M" }])
  assert.equal(outbound().length, 1)
  assert.equal(outbound()[0].body, "La Colnago en talla M")
})

test("if the text fails, the voice note is not sent either", async () => {
  const { deps, sent, outbound } = captioned([fromCustomer(COPY_A.id, 1, "telnyx")])
  deps.sendText = async () => {
    sent.push({ kind: "text" })
    return { ok: false, error: "Telnyx dijo que no", errorCode: 40008 }
  }

  const result = await sendInboxWhatsApp(deps, {
    contact: COPY_A,
    teamMemberId: "team-1",
    text: "Mira esto",
    media: VOICE,
  })

  assert.equal(result.ok, false)
  assert.equal(!result.ok && result.status, 502)
  assert.deepEqual(sent, [{ kind: "text" }])
  assert.equal(outbound().length, 0)
})

test("if only the audio fails, the operator is told the text did go out", async () => {
  const { deps, outbound } = captioned([fromCustomer(COPY_A.id, 1, "telnyx")])
  deps.sendMedia = async () => ({ ok: false, error: "Telnyx dijo que no", errorCode: 40008 })

  const result = await sendInboxWhatsApp(deps, {
    contact: COPY_A,
    teamMemberId: "team-1",
    text: "Mira esto",
    media: VOICE,
  })

  assert.equal(result.ok, false)
  assert.match(!result.ok ? result.error : "", /texto sí salió/)
  // The text really did go out, so it stays in the thread.
  assert.equal(outbound().length, 1)
  assert.equal(outbound()[0].body, "Mira esto")
})
