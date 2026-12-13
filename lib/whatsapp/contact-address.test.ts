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
  findWhatsAppContactByKey,
  findWhatsAppContacts,
  legacyUserIdForm,
  newWhatsAppContact,
  whatsappAddressVariants,
} from "@/lib/whatsapp/contact-address"
import { whatsappKey } from "@/lib/contacts/identity"
import { parseTelnyxWebhook } from "@/lib/integrations/telnyx"
import { processBusinessAppEcho } from "@/lib/whatsapp/process-echo"
import { customerContactLines } from "@/lib/ai/escalation"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"

const HIDDEN_ID = "CO.3312345678904523"
const LEGACY = "3312345678904523" // how the old parser stored it

// --- The shared in-memory Supabase stand-in, over the test's own rows ------

function fakeSupabase(tables: Record<string, Row[]>) {
  const db = new FakeSupabase()
  for (const [name, rows] of Object.entries(tables)) {
    const live = db.table(name)
    live.push(...rows) // the same objects: the test sees every update
    tables[name] = live
  }
  return db.client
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
  // A Colombian mobile: with "+", without it, its 10 digits alone, and those
  // 10 digits with "+" (what normalizePhone leaves of "+300 …").
  assert.deepEqual(whatsappAddressVariants("573001112233"), [
    "+573001112233",
    "573001112233",
    "3001112233",
    "+3001112233",
  ])
  assert.deepEqual(whatsappAddressVariants("+300 111 2233"), [
    "+3001112233",
    "+573001112233",
    "573001112233",
    "3001112233",
  ])
  // A phone outside Colombia comes in without "+" and the echo names it with
  // "+": either way, both forms.
  assert.deepEqual(whatsappAddressVariants("5215512345678"), ["5215512345678", "+5215512345678"])
  assert.deepEqual(whatsappAddressVariants("+5215512345678"), ["+5215512345678", "5215512345678"])
})

test("the lookup covers every stored form the unique index counts as the same address", () => {
  for (const address of [
    "+573001112233",
    "3001112233",
    "5215512345678",
    "+5215512345678",
    HIDDEN_ID,
    LEGACY,
    "US.ENT.11815799212886844830",
  ]) {
    const variants = whatsappAddressVariants(address)
    assert.ok(variants.length > 0, address)
    for (const v of variants) assert.equal(whatsappKey(v), whatsappKey(address), `${address} → ${v}`)
  }
  // Stored forms of one Colombian number, all found from the inbound form.
  const variants = whatsappAddressVariants("+573001112233")
  for (const stored of ["+573001112233", "573001112233", "3001112233", "+3001112233"]) {
    assert.ok(variants.includes(stored), stored)
  }
})

test("every form normalizePhone can store with the index's key is in the lookup", () => {
  // However the number was typed (a CRM form, the web form, Lead Ads), what
  // normalizePhone stores must be found from the inbound "+57…" form, and
  // the other way round: the index refuses a second contact for any of them.
  const typed = [
    "+57 300 111 2233",
    "57 300 111 2233",
    "300 111 2233",
    "+300 111 2233",
    "(300) 111-2233",
    "+573001112233",
  ]
  const stored = typed.map(normalizePhone)
  for (const form of stored) {
    assert.equal(whatsappKey(form), "573001112233", form)
    assert.ok(whatsappAddressVariants("+573001112233").includes(form), `inbound → ${form}`)
    assert.ok(whatsappAddressVariants(form).includes("+573001112233"), `${form} → inbound`)
  }
})

test("a contact typed as '+' and its 10 digits is found from the inbound form", async () => {
  const contacts: Row[] = [
    { id: "c-typed", whatsapp_phone: "+3001112233", phone: "+3001112233", first_name: "Rosa", updated_at: "1" },
  ]
  const supabase = fakeSupabase({ crm_contacts: contacts })
  assert.equal(await findWhatsAppContact(supabase, "+573001112233"), "c-typed")
  assert.equal(contacts[0].whatsapp_phone, "+3001112233") // a phone is never rewritten
})

test("by key: a phone stored in any written form is found; ids and other numbers are not", async () => {
  const contacts: Row[] = [
    { id: "c-spaced", whatsapp_phone: "300 111 2233", updated_at: "2026-12-01T00:00:00Z" },
    // Same last four digits, another number.
    { id: "c-other", whatsapp_phone: "+573009992233", updated_at: "2026-12-02T00:00:00Z" },
    { id: "c-hidden", whatsapp_phone: "CO.3312345678902233", updated_at: "2026-12-03T00:00:00Z" },
  ]
  const supabase = fakeSupabase({ crm_contacts: contacts })
  const warn = console.warn
  console.warn = () => {}
  try {
    // The usual lookup misses the spaced form; the key finds it.
    assert.equal(await findWhatsAppContact(supabase, "+573001112233"), null)
    assert.equal(await findWhatsAppContactByKey(supabase, "+573001112233"), "c-spaced")
    assert.equal(await findWhatsAppContactByKey(supabase, "+573005552233"), null)
    // Never for a hidden-number id: compared exactly, never by its digits.
    assert.equal(await findWhatsAppContactByKey(supabase, HIDDEN_ID), null)
  } finally {
    console.warn = warn
  }
})

test("a contact stored as the bare 10 digits is found, not created again", async () => {
  const contacts: Row[] = [
    { id: "c-manual", whatsapp_phone: "3001112233", phone: "3001112233", first_name: "Rosa", updated_at: "1" },
  ]
  assert.equal(await findWhatsAppContact(fakeSupabase({ crm_contacts: contacts }), "+573001112233"), "c-manual")
  assert.equal(contacts[0].whatsapp_phone, "3001112233") // a phone is never rewritten
})

test("a phone outside Colombia is found from the echo's '+' form and never rewritten", async () => {
  const contacts: Row[] = [
    { id: "c-mx", whatsapp_phone: "5215512345678", phone: "5215512345678", first_name: "Lupe", updated_at: "1" },
  ]
  const supabase = fakeSupabase({ crm_contacts: contacts })
  assert.equal(await findWhatsAppContact(supabase, "+5215512345678"), "c-mx")
  assert.equal(contacts[0].whatsapp_phone, "5215512345678")
  assert.equal(contacts[0].phone, "5215512345678")
  assert.equal(contacts[0].first_name, "Lupe")
})

test("hidden-number customers get names that tell them apart", () => {
  const a = newWhatsAppContact("CO.11112222333344445555")
  const b = newWhatsAppContact("CO.99998888777766661234")
  assert.notEqual(`${a.first_name} ${a.last_name}`, `${b.first_name} ${b.last_name}`)
  assert.equal(`${b.first_name} ${b.last_name}`, "Cliente oculto …1234")
})

test("a hidden-number customer gets no fake phone and a readable name", () => {
  assert.deepEqual(newWhatsAppContact(HIDDEN_ID), {
    first_name: "Cliente",
    last_name: "oculto …4523",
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
      last_name: "oculto …4523",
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

// A state the real database cannot reach: the old form and the real id share
// one key, so with the unique index the two rows never exist side by side
// (migration 009 merges them before creating it), and without the index the
// upgrade does not collide. The fake lets the test seed both rows anyway, to
// pin down the defensive branch: should the upgrade ever be refused, the
// lookup must not break and must not lose either row.
test("(impossible with the index) old-form row next to the real id's: the upgrade collides, both are still found", async () => {
  const contacts: Row[] = [
    { id: "c-old", whatsapp_phone: LEGACY, phone: LEGACY, first_name: LEGACY, updated_at: "2026-12-12T17:57:57Z" },
    { id: "c-real", whatsapp_phone: HIDDEN_ID, phone: null, first_name: "Cliente", updated_at: "2026-12-12T14:18:32Z" },
  ]
  const supabase = fakeSupabase({ crm_contacts: contacts })
  const warnings: unknown[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => warnings.push(args)
  try {
    assert.deepEqual(await findWhatsAppContacts(supabase, HIDDEN_ID), ["c-old", "c-real"])
    // The index refused a second "CO." row: the old one stays as it was,
    // with a warning, not an error.
    assert.equal(contacts[0].whatsapp_phone, LEGACY)
    assert.equal(contacts[1].whatsapp_phone, HIDDEN_ID)
    assert.equal(warnings.length, 1)
    // The most recently active one is the conversation's contact.
    assert.equal(await findWhatsAppContact(supabase, HIDDEN_ID), "c-old")
  } finally {
    console.warn = warn
  }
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
  await supabase
    .from("crm_contacts")
    // ai_enabled: the database default.
    .insert({ ...newWhatsAppContact(address), ai_enabled: true, updated_at: "1" })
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
