// ---------------------------------------------------------------------------
// Tests for finding or creating the contact of an inbound message or form
// when the same customer arrives twice at once, and for saving a message
// whose contact a merge deleted meanwhile. The fake database refuses
// duplicate contacts like the real unique indexes do.
// Numbers, ids and texts are made up.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import type { MessageReferral } from "@/lib/integrations/whatsapp"
import {
  assignContactIfUnassigned,
  findContactBySocialId,
  findOrCreateContact,
  findOrCreateLeadContact,
  findOrCreateWhatsAppContact,
  refindWhatsAppContact,
  saveInboundInteraction,
  saveSentReply,
  type InboundSave,
} from "@/lib/contacts/ingest"
import { findWhatsAppContact } from "@/lib/whatsapp/contact-address"
import { normalizePhone } from "@/lib/utils"
import { FakeSupabase, type Row, type FakeOptions } from "@/lib/test-support/fake-supabase"
import { mergeLog, stubClient } from "@/lib/test-support/client-stubs"

const PHONE = "+573000000101"
const IG_SENDER = "17840000000000101"
const AD: MessageReferral = { source_type: "ad", source_id: "ad-1", headline: "Bici de ruta" }

function fake(seed: Record<string, Row[]> = {}, options: FakeOptions = {}) {
  return new FakeSupabase({ crm_contacts: [], crm_interactions: [], ...seed }, options)
}

/** Runs `fn` with console.log / console.error captured (the code logs a lot). */
async function quietly<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[]; errors: string[] }> {
  const logs: string[] = []
  const errors: string[] = []
  const { log, error, warn } = console
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "))
  console.warn = (...a: unknown[]) => logs.push(a.map(String).join(" "))
  console.error = (...a: unknown[]) => errors.push(a.map(String).join(" "))
  try {
    return { result: await fn(), logs, errors }
  } finally {
    Object.assign(console, { log, error, warn })
  }
}

/** What process-inbound does with one WhatsApp message, up to saving it. */
async function receiveWhatsApp(
  db: FakeSupabase,
  message: { id: string; body: string; referral?: MessageReferral; senderName?: string },
  address = PHONE
): Promise<{ raced: boolean | null; saved: InboundSave | null; lost?: boolean }> {
  const supabase = db.client
  const resolved = await findOrCreateWhatsAppContact(supabase, {
    address,
    senderName: message.senderName,
    referral: message.referral,
  })
  if (!resolved.ok) return { raced: null, saved: null, lost: true }
  const saved = await saveInboundInteraction(
    supabase,
    {
      contact_id: resolved.id,
      type: "whatsapp_message",
      direction: "inbound",
      body: message.body,
      channel_message_id: message.id,
      occurred_at: "2026-12-13T15:00:00Z",
    },
    { label: "WhatsApp", refindContact: () => refindWhatsAppContact(supabase, address) }
  )
  return { raced: resolved.raced, saved }
}

// --- WhatsApp: a new customer's burst of messages ----------------------------

test("two first messages from a new customer at once: one contact, both messages saved", async () => {
  const db = fake()
  const { result, errors } = await quietly(() =>
    Promise.all([
      receiveWhatsApp(db, { id: "wamid.burst-1", body: "Hola", senderName: "Ana Ruiz" }),
      receiveWhatsApp(db, { id: "wamid.burst-2", body: "¿Tienen la bici del anuncio?", senderName: "Ana Ruiz" }),
    ])
  )

  const contacts = db.table("crm_contacts")
  assert.equal(contacts.length, 1)
  const [contact] = contacts
  assert.equal(contact.whatsapp_phone, PHONE)
  assert.equal(contact.first_name, "Ana")

  // Both messages are on that contact: nothing lost.
  const saved = db.table("crm_interactions")
  assert.deepEqual(saved.map((m) => m.channel_message_id).sort(), ["wamid.burst-1", "wamid.burst-2"])
  assert.ok(saved.every((m) => m.contact_id === contact.id))
  for (const { saved: outcome } of result) {
    assert.deepEqual(outcome, { status: "saved", contactId: contact.id })
  }
  // It really was a race: one run lost the insert and used the other's contact.
  assert.deepEqual(result.map((r) => r.raced).sort(), [false, true])
  assert.deepEqual(errors, [])
})

test("the ad that came with the message that lost the race is still recorded", async () => {
  const db = fake()
  await quietly(() =>
    Promise.all([
      receiveWhatsApp(db, { id: "wamid.ad-1", body: "Hola" }),
      receiveWhatsApp(db, { id: "wamid.ad-2", body: "Info", referral: AD }),
    ])
  )
  const [contact] = db.table("crm_contacts")
  assert.equal(db.table("crm_contacts").length, 1)
  assert.equal(contact.source_detail, "Pauta: Bici de ruta")
  assert.equal(contact.utm_source, "meta_ctwa")
})

test("a known customer arriving from an ad gets it recorded, unless an earlier one is there", async () => {
  const db = fake({
    crm_contacts: [
      { id: "c-plain", whatsapp_phone: PHONE, source_detail: null, utm_source: null, updated_at: "2026-12-01T00:00:00Z" },
    ],
  })
  await quietly(() => receiveWhatsApp(db, { id: "wamid.late-1", body: "Info", referral: AD }))
  const [contact] = db.table("crm_contacts")
  assert.equal(contact.source_detail, "Pauta: Bici de ruta")
  assert.equal(contact.utm_source, "meta_ctwa")
  assert.ok(Date.parse(contact.updated_at) > Date.parse("2026-12-01T00:00:00Z"))

  // A second ad later never replaces the first.
  await quietly(() =>
    receiveWhatsApp(db, {
      id: "wamid.late-2",
      body: "Y esta otra?",
      referral: { source_type: "ad", headline: "Casco aero" },
    })
  )
  assert.equal(contact.source_detail, "Pauta: Bici de ruta")
  assert.equal(db.table("crm_contacts").length, 1)
})

test("a contact that came from the web form keeps its attribution when it arrives from an ad", async () => {
  // utm_* filled by the form, no source_detail: the ad must not mix in.
  const fromForm = {
    id: "c-web",
    whatsapp_phone: PHONE,
    source: "website_form",
    source_detail: null,
    utm_source: "google",
    utm_medium: "cpc",
    utm_campaign: "ruta",
    updated_at: "2026-12-01T00:00:00Z",
  }
  const db = fake({ crm_contacts: [fromForm] })
  await quietly(() => receiveWhatsApp(db, { id: "wamid.web-ad", body: "Info", referral: AD }))
  const [contact] = db.table("crm_contacts")
  assert.equal(contact.source_detail, null)
  assert.equal(contact.utm_source, "google")
  assert.equal(contact.utm_medium, "cpc")
  // The message is saved; process-inbound keeps the ad in its channel_metadata.
  assert.equal(db.table("crm_interactions").length, 1)
})

// --- A phone stored in another form than the inbound one ----------------------

test("a contact typed as '+300…' gets the customer's WhatsApp messages, none lost", async () => {
  // normalizePhone keeps "+300 000 0101" as "+3000000101"; the index gives it
  // the key of "+573000000101", the form WhatsApp sends.
  const typed = normalizePhone("+300 000 0101")
  const db = fake({ crm_contacts: [{ id: "c-typed", whatsapp_phone: typed, updated_at: "1" }] })
  const { result, errors } = await quietly(() =>
    receiveWhatsApp(db, { id: "wamid.typed-1", body: "Hola" })
  )
  assert.deepEqual(result.saved, { status: "saved", contactId: "c-typed" })
  assert.equal(db.table("crm_contacts").length, 1)
  assert.deepEqual(errors, [])
})

test("a phone stored in a form no lookup tries: the collision finds it by key", async () => {
  // Written by hand with spaces (not through normalizePhone): the usual
  // lookup misses it, the insert is refused (same key), and the key finds it.
  const db = fake({ crm_contacts: [{ id: "c-spaced", whatsapp_phone: "300 000 0101", updated_at: "1" }] })
  const { result, errors } = await quietly(() =>
    receiveWhatsApp(db, { id: "wamid.spaced-1", body: "Hola" })
  )
  assert.equal(result.lost, undefined)
  assert.equal(result.raced, true)
  assert.deepEqual(result.saved, { status: "saved", contactId: "c-spaced" })
  assert.equal(db.table("crm_contacts").length, 1)
  assert.deepEqual(errors, [])
})

test("a form typed as '+300…' for a customer already on WhatsApp reuses the contact", async () => {
  const db = fake({ crm_contacts: [{ id: "c-wa", whatsapp_phone: PHONE, updated_at: "1" }] })
  const { result, errors } = await quietly(() =>
    findOrCreateLeadContact(db.client, {
      phone: normalizePhone("+300 000 0101"),
      email: null,
      insert: { first_name: "Ana", whatsapp_phone: normalizePhone("+300 000 0101") },
      label: "LeadForm",
    })
  )
  assert.equal(result.ok && result.id, "c-wa")
  assert.equal(db.table("crm_contacts").length, 1)
  assert.deepEqual(errors, [])
})

// --- The 23505 re-read -------------------------------------------------------

test("an insert refused as a duplicate reads the contact again and uses it", async () => {
  // The other run's contact appears right after this run looked and missed.
  const db = fake({ crm_contacts: [{ id: "c-winner", whatsapp_phone: PHONE }] })
  let lookups = 0
  const { result, logs } = await quietly(() =>
    findOrCreateContact({
      label: "WhatsApp",
      find: async () => (++lookups === 1 ? null : { id: "c-winner" }),
      create: async () =>
        await db.client
          .from("crm_contacts")
          .insert({ whatsapp_phone: "573000000101", first_name: "Ana" })
          .select("id")
          .single(),
    })
  )
  assert.deepEqual(result, { ok: true, id: "c-winner", existing: { id: "c-winner" }, raced: true })
  assert.equal(db.table("crm_contacts").length, 1)
  assert.ok(logs.some((l) => l.includes("Contact race resolved: c-winner")))
})

test("a duplicate whose contact cannot be found again is reported, never swallowed", async () => {
  const db = fake({ crm_contacts: [{ id: "c-hidden", whatsapp_phone: PHONE }] })
  const { result, errors } = await quietly(() =>
    findOrCreateContact({
      label: "WhatsApp",
      find: async () => null,
      create: async () =>
        await db.client.from("crm_contacts").insert({ whatsapp_phone: PHONE }).select("id").single(),
    })
  )
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.error?.code, "23505")
  assert.match(errors.join("\n"), /crm_contacts_whatsapp_key_unique/)
})

test("any other insert failure is reported with its error", async () => {
  const { result } = await quietly(() =>
    findOrCreateContact({
      label: "WhatsApp",
      find: async () => null,
      create: async () => ({ data: null, error: { code: "42501", message: "permission denied" } }),
    })
  )
  assert.deepEqual(result, { ok: false, error: { code: "42501", message: "permission denied" } })
})

// --- The 23503 retry -----------------------------------------------------------

/** A merge done between finding the contact and saving the message. */
function mergeAway(db: FakeSupabase, duplicateId: string, keeperId: string) {
  const contacts = db.table("crm_contacts")
  const dup = contacts.findIndex((c) => c.id === duplicateId)
  const [removed] = contacts.splice(dup, 1)
  const keeper = contacts.find((c) => c.id === keeperId)!
  keeper.whatsapp_phone ??= removed.whatsapp_phone
}

test("a contact merged away while the message was in flight: the message goes to the keeper", async () => {
  const db = fake(
    {
      crm_contacts: [
        { id: "c-dup", whatsapp_phone: PHONE, updated_at: "2026-12-13T10:00:00Z" },
        { id: "c-keep", whatsapp_phone: null, instagram_id: IG_SENDER, updated_at: "2026-12-12T10:00:00Z" },
      ],
    },
    { contactForeignKey: true }
  )
  const supabase = db.client
  const resolved = await quietly(() => findOrCreateWhatsAppContact(supabase, { address: PHONE }))
  assert.ok(resolved.result.ok && resolved.result.id === "c-dup")

  mergeAway(db, "c-dup", "c-keep")

  const { result, logs } = await quietly(() =>
    saveInboundInteraction(
      supabase,
      { contact_id: "c-dup", type: "whatsapp_message", direction: "inbound", body: "Hola", channel_message_id: "wamid.mid-flight" },
      { label: "WhatsApp", refindContact: () => findWhatsAppContact(supabase, PHONE) }
    )
  )
  assert.deepEqual(result, { status: "saved", contactId: "c-keep" })
  assert.deepEqual(
    db.table("crm_interactions").map((m) => [m.contact_id, m.channel_message_id]),
    [["c-keep", "wamid.mid-flight"]]
  )
  assert.ok(logs.some((l) => l.includes("merged while the message was in flight")))
})

test("a contact gone with nobody taking over its number: the message is reported lost", async () => {
  const db = fake({ crm_contacts: [] }, { contactForeignKey: true })
  const supabase = db.client
  const result = await saveInboundInteraction(
    supabase,
    { contact_id: "c-gone", type: "whatsapp_message", direction: "inbound", channel_message_id: "wamid.orphan" },
    { label: "WhatsApp", refindContact: () => findWhatsAppContact(supabase, PHONE) }
  )
  assert.equal(result.status, "lost")
  if (result.status === "lost") assert.equal(result.error.code, "23503")
  assert.equal(db.table("crm_interactions").length, 0)
})

test("the retry is tried once, and never on the same contact again", async () => {
  const db = fake({ crm_contacts: [] }, { contactForeignKey: true })
  let lookups = 0
  const result = await saveInboundInteraction(
    db.client,
    { contact_id: "c-gone", channel_message_id: "wamid.same" },
    {
      label: "WhatsApp",
      refindContact: async () => {
        lookups += 1
        return "c-gone"
      },
    }
  )
  assert.equal(result.status, "lost")
  assert.equal(lookups, 1)
})

test("merged away, and the retry finds the message already saved by another run: a duplicate", async () => {
  // Run A finds the contact, a merge deletes it, and meanwhile run B (a
  // second delivery of the same message) saved it on the keeper. A's retry
  // on the keeper hits the unique channel_message_id: not a loss.
  const db = fake(
    { crm_contacts: [{ id: "c-keep", whatsapp_phone: PHONE, updated_at: "1" }] },
    { contactForeignKey: true }
  )
  const { result, errors } = await quietly(() =>
    saveInboundInteraction(
      db.client,
      { contact_id: "c-dup", type: "whatsapp_message", direction: "inbound", channel_message_id: "wamid.both" },
      {
        label: "WhatsApp",
        refindContact: async () => {
          db.table("crm_interactions").push({ id: "i-b", contact_id: "c-keep", channel_message_id: "wamid.both" })
          return "c-keep"
        },
      }
    )
  )
  assert.deepEqual(result, { status: "duplicate" })
  assert.equal(db.table("crm_interactions").length, 1)
  assert.deepEqual(errors, [])
})

// --- The bot's reply, when the contact is merged while the AI thinks ----------

// crm_contact_merged_into works on uuids (mergedInto ignores anything else).
const MERGED = "00000000-0000-4000-8000-000000000101"
const KEEPER = "00000000-0000-4000-8000-000000000102"
const REPLY_TEXT = "Claro, la tenemos en talla M. ¿Te la aparto?"

function botReply(contactId: string): Row & { contact_id: string } {
  return {
    contact_id: contactId,
    type: "instagram_message",
    direction: "outbound",
    body: REPLY_TEXT,
    channel_metadata: { ai_generated: true },
  }
}

/** A database where MERGED is gone (merged into KEEPER) and the merge log says so, or not. */
function afterMerge(log: Record<string, string>) {
  const db = fake({ crm_contacts: [{ id: KEEPER, instagram_id: IG_SENDER }] }, { contactForeignKey: true })
  const { client, rpcCalls } = stubClient(db, { rpc: mergeLog(log) })
  return { db, client: client as unknown as FakeSupabase["client"], rpcCalls }
}

test("the bot's reply, its contact merged while the AI thought: saved on the keeper from the merge log", async () => {
  const { db, client, rpcCalls } = afterMerge({ [MERGED]: KEEPER })
  let lookups = 0
  const { result, errors } = await quietly(() =>
    saveSentReply(client, botReply(MERGED), {
      label: "Instagram",
      answering: "mid.customer-1",
      refindContact: async () => {
        lookups += 1
        return null
      },
    })
  )
  assert.deepEqual(result, { status: "saved", contactId: KEEPER })
  assert.deepEqual(
    db.table("crm_interactions").map((m) => [m.contact_id, m.body]),
    [[KEEPER, REPLY_TEXT]]
  )
  assert.deepEqual(rpcCalls, [{ fn: "crm_contact_merged_into", args: { p_id: MERGED } }])
  assert.equal(lookups, 0, "the merge log answered: no lookup by identifier")
  assert.deepEqual(errors, [])
})

test("the bot's reply, merge log silent: found again by the customer's id", async () => {
  const { db, client } = afterMerge({})
  const { result } = await quietly(() =>
    saveSentReply(client, botReply(MERGED), {
      label: "Instagram",
      answering: "mid.customer-1",
      refindContact: async () => (await findContactBySocialId(db.client, "instagram_id", IG_SENDER))?.id ?? null,
    })
  )
  assert.deepEqual(result, { status: "saved", contactId: KEEPER })
  assert.equal(db.table("crm_interactions")[0].contact_id, KEEPER)
})

test("the bot's reply that still cannot be saved is logged with its ids, never its text", async () => {
  const { db, client } = afterMerge({})
  const { result, errors } = await quietly(() =>
    saveSentReply(client, botReply(MERGED), {
      label: "Instagram",
      answering: "mid.customer-1",
      refindContact: async () => null,
    })
  )
  assert.equal(result.status, "lost")
  if (result.status === "lost") assert.equal(result.error.code, "23503")
  assert.equal(db.table("crm_interactions").length, 0)
  const logged = errors.join("\n")
  assert.match(logged, /Reply sent but NOT saved/)
  assert.ok(logged.includes(MERGED), "names the contact")
  assert.ok(logged.includes("mid.customer-1"), "names the customer's message it answers")
  assert.match(logged, /23503/)
  assert.ok(!logged.includes(REPLY_TEXT), "not the text")
})

test("the bot's reply on a contact that still exists is saved as is, without asking the merge log", async () => {
  const { db, client, rpcCalls } = afterMerge({})
  const { result, errors } = await quietly(() =>
    saveSentReply(client, botReply(KEEPER), {
      label: "Instagram",
      answering: "mid.customer-1",
      refindContact: async () => null,
    })
  )
  assert.deepEqual(result, { status: "saved", contactId: KEEPER })
  assert.equal(db.table("crm_interactions").length, 1)
  assert.deepEqual(rpcCalls, [])
  assert.deepEqual(errors, [])
})

test("a message already saved is a duplicate, not a loss", async () => {
  const db = fake({ crm_interactions: [{ id: "i-1", contact_id: "c-1", channel_message_id: "wamid.twice" }] })
  const result = await saveInboundInteraction(
    db.client,
    { contact_id: "c-1", channel_message_id: "wamid.twice" },
    { label: "WhatsApp", refindContact: async () => "c-1" }
  )
  assert.deepEqual(result, { status: "duplicate" })
})

// --- Instagram / Messenger -----------------------------------------------------

/** What the Instagram webhook does with one delivery, up to saving it. */
async function receiveInstagram(db: FakeSupabase, mid: string): Promise<InboundSave | null> {
  const supabase = db.client
  const find = () => findContactBySocialId(supabase, "instagram_id", IG_SENDER)
  const resolved = await findOrCreateContact({
    label: "Instagram",
    find,
    create: async () =>
      await supabase
        .from("crm_contacts")
        .insert({ first_name: "Instagram", last_name: "User 000101", instagram_id: IG_SENDER })
        .select("id")
        .single(),
  })
  if (!resolved.ok) return null
  return saveInboundInteraction(
    supabase,
    { contact_id: resolved.id, type: "instagram_message", direction: "inbound", channel_message_id: mid },
    { label: "Instagram", refindContact: async () => (await find())?.id ?? null }
  )
}

test("Meta delivering a new customer's Instagram message twice: one contact, one message", async () => {
  const db = fake()
  const { result, errors } = await quietly(() =>
    Promise.all([receiveInstagram(db, "mid.twice"), receiveInstagram(db, "mid.twice")])
  )
  assert.equal(db.table("crm_contacts").length, 1)
  assert.equal(db.table("crm_interactions").length, 1)
  assert.deepEqual(result.map((r) => r?.status).sort(), ["duplicate", "saved"])
  assert.deepEqual(errors, [])
})

test("with copies made before the index, every message lands on the oldest", async () => {
  const db = fake({
    crm_contacts: [
      { id: "ig-newer", instagram_id: IG_SENDER, utm_source: null, created_at: "2026-11-02T10:00:00.300Z" },
      { id: "ig-older", instagram_id: IG_SENDER, utm_source: "meta_ctd", created_at: "2026-11-02T10:00:00.100Z" },
    ],
  })
  assert.deepEqual(await findContactBySocialId(db.client, "instagram_id", IG_SENDER), {
    ...db.table("crm_contacts")[1],
  })
  assert.equal(await findContactBySocialId(db.client, "facebook_id", IG_SENDER), null)
})

// --- Lead forms ------------------------------------------------------------------

const KNOWN_ON_WHATSAPP = {
  id: "c-wa",
  first_name: "Ana",
  last_name: "Ruiz",
  whatsapp_phone: PHONE,
  phone: PHONE,
  email: null,
  source: "whatsapp",
  utm_source: "meta_ctwa",
  assigned_to: null,
  updated_at: "2026-12-01T00:00:00Z",
}

test("the public web form reuses a known customer's contact and changes nothing, not even an empty email", async () => {
  const db = fake({ crm_contacts: [KNOWN_ON_WHATSAPP] })
  const result = await findOrCreateLeadContact(db.client, {
    // Typed in the form the local way.
    phone: normalizePhone("300 000 0101"),
    email: "someone@example.com",
    insert: { first_name: "Otro Nombre", source: "website_form", utm_source: "google", whatsapp_phone: PHONE },
    label: "LeadForm",
  })
  assert.equal(result.ok && result.id, "c-wa")
  assert.equal(db.table("crm_contacts").length, 1)
  // Anyone can type a customer's phone there: their contact stays as it was.
  assert.deepEqual(db.table("crm_contacts")[0], KNOWN_ON_WHATSAPP)
})

test("Lead Ads fills a known customer's empty email, and nothing else", async () => {
  const db = fake({ crm_contacts: [KNOWN_ON_WHATSAPP] })
  await findOrCreateLeadContact(db.client, {
    phone: PHONE,
    email: "ana@example.com",
    insert: { first_name: "Otro", whatsapp_phone: PHONE },
    label: "Facebook",
    fillEmptyEmail: true,
    realName: { first_name: "Otro", last_name: "Nombre" },
  })
  // A real name ("Ana Ruiz") is never replaced.
  assert.deepEqual(db.table("crm_contacts")[0], { ...KNOWN_ON_WHATSAPP, email: "ana@example.com" })
})

test("Lead Ads gives its real name to a contact whose name was made up", async () => {
  const db = fake({
    crm_contacts: [
      { id: "c-num", whatsapp_phone: PHONE, first_name: PHONE, last_name: "", updated_at: "2" },
      { id: "c-ig", instagram_id: IG_SENDER, first_name: "Instagram", last_name: "User 000101", email: "x@example.com", updated_at: "1" },
    ],
  })
  await findOrCreateLeadContact(db.client, {
    phone: PHONE,
    email: null,
    insert: {},
    label: "Facebook",
    fillEmptyEmail: true,
    realName: { first_name: "Ana", last_name: "Ruiz" },
  })
  const [byPhone] = db.table("crm_contacts")
  assert.equal(byPhone.first_name, "Ana")
  assert.equal(byPhone.last_name, "Ruiz")

  // A made-up name never replaces another made-up name.
  await findOrCreateLeadContact(db.client, {
    phone: null,
    email: "x@example.com",
    insert: {},
    label: "Facebook",
    realName: { first_name: "Facebook", last_name: "" },
  })
  assert.equal(db.table("crm_contacts")[1].first_name, "Instagram")
})

test("a form never replaces an email the contact already has", async () => {
  const db = fake({
    crm_contacts: [{ id: "c-wa", whatsapp_phone: PHONE, email: "real@example.com", updated_at: "1" }],
  })
  await findOrCreateLeadContact(db.client, {
    phone: PHONE,
    email: "someone-else@example.com",
    insert: { whatsapp_phone: PHONE },
    label: "Facebook",
    fillEmptyEmail: true,
  })
  assert.equal(db.table("crm_contacts")[0].email, "real@example.com")
})

test("without a phone, the form finds the contact by its email", async () => {
  const db = fake({
    crm_contacts: [{ id: "c-mail", email: "ana@example.com", first_name: "Ana", created_at: "2026-10-01T00:00:00Z" }],
  })
  const result = await findOrCreateLeadContact(db.client, {
    phone: null,
    email: "ana@example.com",
    insert: { email: "ana@example.com", first_name: "Ana B." },
    label: "LeadForm",
  })
  assert.equal(result.ok && result.id, "c-mail")
  assert.equal(db.table("crm_contacts").length, 1)
  assert.equal(db.table("crm_contacts")[0].first_name, "Ana")
})

test("a new person's form creates the contact", async () => {
  const db = fake({ crm_contacts: [{ id: "c-other", whatsapp_phone: "+573000000999" }] })
  const result = await findOrCreateLeadContact(db.client, {
    phone: PHONE,
    email: null,
    insert: { first_name: "Luis", whatsapp_phone: PHONE, phone: PHONE, source: "website_form" },
    label: "LeadForm",
  })
  assert.ok(result.ok && result.existing === null)
  assert.equal(db.table("crm_contacts").length, 2)
  assert.equal(db.table("crm_contacts")[1].first_name, "Luis")
})

test("a double click on the form: one contact, both submissions on it", async () => {
  const db = fake()
  const submit = () =>
    findOrCreateLeadContact(db.client, {
      phone: PHONE,
      email: "luis@example.com",
      insert: { first_name: "Luis", whatsapp_phone: PHONE, phone: PHONE, email: "luis@example.com" },
      label: "LeadForm",
    })
  const { result } = await quietly(() => Promise.all([submit(), submit()]))
  assert.equal(db.table("crm_contacts").length, 1)
  const id = db.table("crm_contacts")[0].id
  assert.deepEqual(result.map((r) => r.ok && r.id), [id, id])
})

test("a lead's team member goes to the contact only when it has none", async () => {
  const db = fake({
    crm_contacts: [
      { id: "c-free", assigned_to: null },
      { id: "c-taken", assigned_to: "member-1" },
    ],
  })
  await assignContactIfUnassigned(db.client, "c-free", "member-2")
  await assignContactIfUnassigned(db.client, "c-taken", "member-2")
  await assignContactIfUnassigned(db.client, "c-free", null)
  assert.deepEqual(
    db.table("crm_contacts").map((c) => [c.id, c.assigned_to]),
    [
      ["c-free", "member-2"],
      ["c-taken", "member-1"],
    ]
  )
})
