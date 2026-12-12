// ---------------------------------------------------------------------------
// Tests for WhatsApp addresses: phones and the user ids of customers who hide
// their number, found the same way by the inbound webhook and the echoes.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { isWhatsAppUserId, normalizePhone, whatsappLink } from "@/lib/utils"
import {
  findWhatsAppContact,
  legacyUserIdForm,
  newWhatsAppContact,
  whatsappAddressVariants,
} from "@/lib/whatsapp/contact-address"
import { parseTelnyxWebhook } from "@/lib/integrations/telnyx"
import { processBusinessAppEcho } from "@/lib/whatsapp/process-echo"
import { customerContactLines } from "@/lib/ai/escalation"
import type { createAdminClient } from "@/lib/supabase/admin"

const HIDDEN_ID = "CO.3312345678904523"
const LEGACY = "3312345678904523" // how the old parser stored it

// --- A tiny in-memory stand-in for the Supabase client ---------------------

type Row = Record<string, unknown>

function fakeSupabase(tables: Record<string, Row[]>) {
  let nextId = 1
  function from(table: string) {
    const rows = (tables[table] ??= [])
    const filters: ((r: Row) => boolean)[] = []
    let op: { kind: "select" } | { kind: "update"; changes: Row } | { kind: "insert"; row: Row } = {
      kind: "select",
    }
    let order: { col: string; asc: boolean } | null = null
    let limit = Infinity

    const run = () => {
      if (op.kind === "insert") {
        const row = { id: `id-${nextId++}`, ...op.row }
        rows.push(row)
        return { data: row, error: null }
      }
      let hit = rows.filter((r) => filters.every((f) => f(r)))
      if (op.kind === "update") {
        const changes = op.changes
        hit.forEach((r) => Object.assign(r, changes))
        return { data: null, error: null }
      }
      if (order) {
        const { col, asc } = order
        hit = [...hit].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (asc ? 1 : -1))
      }
      return { data: hit.slice(0, limit), error: null }
    }

    const q = {
      select: () => q,
      insert: (row: Row) => ((op = { kind: "insert", row }), q),
      update: (changes: Row) => ((op = { kind: "update", changes }), q),
      eq: (col: string, v: unknown) => (filters.push((r) => r[col] === v), q),
      in: (col: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[col])), q),
      order: (col: string, o: { ascending: boolean }) => ((order = { col, asc: o.ascending }), q),
      limit: (n: number) => ((limit = n), q),
      single: async () => run(),
      maybeSingle: async () => {
        const { data } = run()
        return { data: Array.isArray(data) ? (data[0] ?? null) : data, error: null }
      },
      then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
        Promise.resolve(run()).then(ok, ko),
    }
    return q
  }
  return { from } as unknown as ReturnType<typeof createAdminClient>
}

// --- The address itself ----------------------------------------------------

test("a WhatsApp user id is recognized and kept as is by the one normalizer", () => {
  assert.equal(isWhatsAppUserId(HIDDEN_ID), true)
  assert.equal(isWhatsAppUserId("US.ENT.11815799212886844830"), true)
  assert.equal(isWhatsAppUserId("+573001112233"), false)
  assert.equal(isWhatsAppUserId(LEGACY), false)
  assert.equal(normalizePhone(` ${HIDDEN_ID} `), HIDDEN_ID)
  // Phones are untouched by the change.
  assert.equal(normalizePhone("3001112233"), "+573001112233")
  assert.equal(normalizePhone("573001112233"), "+573001112233")
})

test("only an id past 15 digits has an old form: it can never be a phone", () => {
  assert.equal(legacyUserIdForm(HIDDEN_ID), LEGACY)
  assert.equal(legacyUserIdForm("CO.12345"), null)
  assert.equal(legacyUserIdForm("+573001112233"), null)
  assert.deepEqual(whatsappAddressVariants(HIDDEN_ID), [HIDDEN_ID, LEGACY])
  assert.deepEqual(whatsappAddressVariants("573001112233"), ["+573001112233"])
})

test("a hidden-number customer gets no fake phone and a readable name", () => {
  assert.deepEqual(newWhatsAppContact(HIDDEN_ID), {
    first_name: "Cliente",
    last_name: "(número oculto)",
    whatsapp_phone: HIDDEN_ID,
    phone: null,
  })
  assert.deepEqual(newWhatsAppContact(HIDDEN_ID, "Ana María Pérez"), {
    first_name: "Ana",
    last_name: "María Pérez",
    whatsapp_phone: HIDDEN_ID,
    phone: null,
  })
  // Phone customers: as before.
  assert.deepEqual(newWhatsAppContact("+573001112233"), {
    first_name: "+573001112233",
    last_name: "",
    whatsapp_phone: "+573001112233",
    phone: "+573001112233",
  })
})

test("no wa.me link or 'Celular' line for an id or its old 16-digit form", () => {
  assert.equal(whatsappLink(HIDDEN_ID), null)
  assert.equal(whatsappLink(LEGACY), null)
  assert.equal(whatsappLink("+573001112233"), "https://wa.me/573001112233")
  assert.match(customerContactLines(HIDDEN_ID), /Número oculto/)
  assert.match(customerContactLines(LEGACY), /Número oculto/)
  assert.doesNotMatch(customerContactLines(HIDDEN_ID), /wa\.me/)
})

// --- Finding the contact ---------------------------------------------------

test("a contact stored under the old digits is found and upgraded to the id", async () => {
  const contacts: Row[] = [
    { id: "c-old", whatsapp_phone: LEGACY, phone: LEGACY, first_name: LEGACY, last_name: "", updated_at: "1" },
    { id: "c-other", whatsapp_phone: "+573001112233", phone: "+573001112233", first_name: "Luis", updated_at: "2" },
  ]
  const supabase = fakeSupabase({ crm_contacts: contacts })
  assert.equal(await findWhatsAppContact(supabase, HIDDEN_ID), "c-old")
  assert.deepEqual(
    { ...contacts[0] },
    {
      id: "c-old",
      whatsapp_phone: HIDDEN_ID,
      phone: null,
      first_name: "Cliente",
      last_name: "(número oculto)",
      updated_at: "1",
    }
  )
  // Next time it is a plain match; the other contact was never touched.
  assert.equal(await findWhatsAppContact(supabase, HIDDEN_ID), "c-old")
  assert.equal(contacts[1].whatsapp_phone, "+573001112233")
})

test("an upgrade keeps a name someone already gave the contact", async () => {
  const contacts: Row[] = [
    { id: "c-1", whatsapp_phone: LEGACY, phone: LEGACY, first_name: "Andrés", last_name: "Gil", updated_at: "1" },
  ]
  await findWhatsAppContact(fakeSupabase({ crm_contacts: contacts }), HIDDEN_ID)
  assert.equal(contacts[0].first_name, "Andrés")
  assert.equal(contacts[0].last_name, "Gil")
  assert.equal(contacts[0].whatsapp_phone, HIDDEN_ID)
})

test("with duplicates, the most recently active contact is the one", async () => {
  const contacts: Row[] = [
    { id: "c-a", whatsapp_phone: LEGACY, phone: LEGACY, first_name: LEGACY, updated_at: "2026-12-12T14:18:32Z" },
    { id: "c-b", whatsapp_phone: LEGACY, phone: LEGACY, first_name: LEGACY, updated_at: "2026-12-12T17:57:57Z" },
  ]
  assert.equal(await findWhatsAppContact(fakeSupabase({ crm_contacts: contacts }), HIDDEN_ID), "c-b")
  // Both carried the same customer: both get the real address.
  assert.deepEqual(contacts.map((c) => c.whatsapp_phone), [HIDDEN_ID, HIDDEN_ID])
})

// --- Inbound and echo agree ------------------------------------------------

test("the shop's answer from the phone lands on the contact the customer's message created", async () => {
  // 1. The hidden-number customer writes (real Telnyx shape, ids replaced).
  const inbound = parseTelnyxWebhook({
    data: {
      event_type: "message.received",
      payload: {
        id: "tx-in",
        type: "WHATSAPP",
        from: { carrier: "", line_type: "", phone_number: HIDDEN_ID },
        to: "+573052451204",
        body: { from: "", from_user_id: HIDDEN_ID, type: "text", text: { body: "Hola" } },
      },
    },
  })
  assert.equal(inbound.kind, "inbound")
  if (inbound.kind !== "inbound") return

  // 2. process-inbound stores the contact under normalizePhone(msg.phone),
  //    after the same lookup (nothing found: a new customer).
  const tables: Record<string, Row[]> = { crm_contacts: [], crm_interactions: [] }
  const supabase = fakeSupabase(tables)
  const address = normalizePhone(inbound.message.phone)
  assert.equal(await findWhatsAppContact(supabase, address), null)
  await supabase.from("crm_contacts").insert({ ...newWhatsAppContact(address), updated_at: "1" })
  const contactId = tables.crm_contacts[0].id

  // 3. Someone at the shop answers from the WhatsApp Business app.
  const echo = parseTelnyxWebhook({
    data: {
      event_type: "message.echo",
      payload: {
        id: "tx-echo",
        type: "WHATSAPP",
        from: { phone_number: "+573052451204" },
        to: HIDDEN_ID,
        body: { from: "+573052451204", to_user_id: HIDDEN_ID, type: "text", text: { body: "Hola!" } },
      },
    },
  })
  assert.equal(echo.kind, "echo")
  if (echo.kind !== "echo") return

  assert.equal(await processBusinessAppEcho(supabase, echo.echo), "saved")
  assert.equal(tables.crm_interactions[0].contact_id, contactId)
  // And the bot stepped back for that customer.
  assert.equal(tables.crm_contacts[0].ai_enabled, false)
})
