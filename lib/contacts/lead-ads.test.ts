// ---------------------------------------------------------------------------
// Tests for saving a Facebook Lead Ads submission: one lead per lead id even
// when Meta delivers it twice at once, a known person keeps their contact,
// and nothing the form brought is lost. Numbers, ids and texts are made up.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { saveLeadAdSubmission } from "@/lib/contacts/lead-ads"
import type { FacebookLeadData, ParsedLeadgenEvent } from "@/lib/integrations/facebook"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"

const PHONE = "+573000000202"
const EVENT: ParsedLeadgenEvent = {
  leadgenId: "leadgen-1",
  pageId: "page-1",
  formId: "form-1",
  createdTime: 1_797_000_000,
}

function lead(extra: Partial<FacebookLeadData> = {}): FacebookLeadData {
  return {
    id: EVENT.leadgenId,
    name: "Luis Gómez",
    first_name: "Luis",
    last_name: "Gómez",
    email: "luis@example.com",
    phone: "300 000 0202",
    city: "Envigado",
    custom_fields: { bici: "ruta" },
    ...extra,
  }
}

function fake(seed: Record<string, Row[]> = {}) {
  return new FakeSupabase({ crm_contacts: [], crm_interactions: [], crm_leads: [], ...seed })
}

async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const { log, error, warn } = console
  console.log = console.error = console.warn = () => {}
  try {
    return await fn()
  } finally {
    Object.assign(console, { log, error, warn })
  }
}

const pickMember = async () => "member-1"

test("the same lead delivered twice at once: one contact, one interaction, one lead", async () => {
  const db = fake()
  const results = await quietly(() =>
    Promise.all([
      saveLeadAdSubmission(db.client, { event: EVENT, lead: lead(), pickMember }),
      saveLeadAdSubmission(db.client, { event: EVENT, lead: lead(), pickMember }),
    ])
  )
  assert.deepEqual(results.map((r) => r.status).sort(), ["duplicate", "saved"])
  assert.equal(db.table("crm_contacts").length, 1)
  assert.equal(db.table("crm_interactions").length, 1)
  assert.equal(db.table("crm_leads").length, 1)
  const [contact] = db.table("crm_contacts")
  assert.equal(db.table("crm_leads")[0].contact_id, contact.id)
  assert.equal(db.table("crm_interactions")[0].channel_message_id, EVENT.leadgenId)
})

test("a new person: the contact has the form's data and no made-up surname", async () => {
  const db = fake()
  const result = await quietly(() =>
    saveLeadAdSubmission(db.client, {
      event: EVENT,
      lead: lead({ name: "", first_name: "", last_name: "", email: null }),
      pickMember,
    })
  )
  assert.equal(result.status, "saved")
  const [contact] = db.table("crm_contacts")
  // "Facebook" alone: recognized as made up when contacts are merged.
  assert.equal(contact.first_name, "Facebook")
  assert.equal(contact.last_name, "")
  assert.equal(contact.whatsapp_phone, PHONE)
  assert.equal(contact.assigned_to, "member-1")
  assert.equal(db.table("crm_leads")[0].assigned_to, "member-1")
})

test("a person already on WhatsApp: same contact, only gaps filled, everything kept on the interaction", async () => {
  const known: Row = {
    id: "c-wa",
    first_name: PHONE, // the WhatsApp name never came
    last_name: "",
    whatsapp_phone: PHONE,
    phone: PHONE,
    email: null,
    city: "Medellin",
    source: "whatsapp",
    assigned_to: "member-9",
    updated_at: "2026-12-01T00:00:00Z",
  }
  const db = fake({ crm_contacts: [known] })
  const result = await quietly(() =>
    saveLeadAdSubmission(db.client, { event: EVENT, lead: lead(), pickMember })
  )
  assert.deepEqual(result, { status: "saved", contactId: "c-wa", existing: true })
  assert.equal(db.table("crm_contacts").length, 1)
  const [contact] = db.table("crm_contacts")
  // Filled: the made-up name and the empty email.
  assert.equal(contact.first_name, "Luis")
  assert.equal(contact.last_name, "Gómez")
  assert.equal(contact.email, "luis@example.com")
  // Kept: the rest, including the person they already have.
  assert.equal(contact.city, "Medellin")
  assert.equal(contact.source, "whatsapp")
  assert.equal(contact.assigned_to, "member-9")
  // What the form brought (the city among it) is on the interaction.
  const [interaction] = db.table("crm_interactions")
  assert.equal(interaction.contact_id, "c-wa")
  assert.deepEqual(interaction.channel_metadata.submitted, {
    name: "Luis Gómez",
    email: "luis@example.com",
    phone: PHONE,
    city: "Envigado",
  })
  assert.deepEqual(JSON.parse(interaction.body).submitted, interaction.channel_metadata.submitted)
})

test("a contact that cannot be saved is reported, and no lead is made", async () => {
  const db = fake()
  // A database that refuses every new contact (lookups still work).
  const from = db.from.bind(db)
  db.from = ((table: string) => {
    const q = from(table)
    if (table === "crm_contacts") {
      q.insert = (() => ({
        select: () => ({
          single: async () => ({ data: null, error: { code: "42501", message: "permission denied" } }),
        }),
      })) as never
    }
    return q
  }) as typeof db.from
  const result = await quietly(() =>
    saveLeadAdSubmission(db.client, { event: EVENT, lead: lead(), pickMember })
  )
  assert.equal(result.status, "lost")
  assert.equal(db.table("crm_leads").length, 0)
  assert.equal(db.table("crm_interactions").length, 0)
})
