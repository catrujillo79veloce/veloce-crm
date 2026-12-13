// ---------------------------------------------------------------------------
// Tests for the "which number do we write this customer from" rule.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  openWindowRoutes,
  phoneKey,
  phoneVariants,
  providerOf,
  resolveWhatsAppRoute,
  resolveWhatsAppRoutes,
  routeFromNewest,
} from "@/lib/whatsapp/customer-route"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"
import type { createAdminClient } from "@/lib/supabase/admin"

type AdminClient = ReturnType<typeof createAdminClient>

// 12-dic-2026, 9:13 a.m. in Bogotá: the morning follow-up run.
const NOW = new Date("2026-12-12T14:13:00Z")
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString()

function inbound(contactId: string, hours: number, provider?: "telnyx") {
  return {
    contact_id: contactId,
    type: "whatsapp_message",
    direction: "inbound",
    occurred_at: hoursAgo(hours),
    channel_metadata: provider ? { phone: "x", provider } : { phone: "x" },
  }
}

function db(tables: Record<string, Row[]>): AdminClient {
  return new FakeSupabase(tables).client
}

/** Reads of `table` fail, as when the database is unreachable. */
function failingOn(table: string, tables: Record<string, Row[]>): AdminClient {
  const fake = new FakeSupabase(tables)
  const failure = { data: null, error: { message: "connection reset" } }
  // Any chain of builder calls; awaiting it gives the error.
  const broken: unknown = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === "then"
          ? (resolve: (value: typeof failure) => unknown) => resolve(failure)
          : () => broken,
    }
  )
  return {
    from: (name: string) => (name === table ? broken : fake.from(name)),
  } as unknown as AdminClient
}

test("the number comes from channel_metadata.provider; no field means Meta", () => {
  assert.equal(providerOf({ provider: "telnyx" }), "telnyx")
  assert.equal(providerOf({ provider: "meta" }), "meta")
  assert.equal(providerOf({ phone: "573001112233" }), "meta")
  assert.equal(providerOf(null), "meta")
  assert.equal(providerOf("telnyx"), "meta")
})

test("one phone matches however it was stored: +57, 57 or bare 10 digits", () => {
  assert.equal(phoneKey("+57 300 111 2233"), "573001112233")
  assert.equal(phoneKey("3001112233"), "573001112233")
  assert.equal(phoneKey(null), "")
  for (const stored of ["+573001112233", "573001112233", "3001112233"]) {
    assert.deepEqual(
      phoneVariants(stored).sort(),
      ["+573001112233", "3001112233", "573001112233"].sort(),
      stored
    )
  }
  // Not Colombian: no local form is made up.
  assert.deepEqual(phoneVariants("+15551234567").sort(), ["+15551234567", "15551234567"])
  assert.deepEqual(phoneVariants(""), [])
})

test("a customer who hides their number is keyed by their WhatsApp user id", () => {
  assert.equal(phoneKey("CO.3312345678904523"), "CO.3312345678904523")
  // Itself, and the digits-only form such ids were once stored in.
  assert.deepEqual(phoneVariants("CO.3312345678904523"), [
    "CO.3312345678904523",
    "3312345678904523",
  ])
})

test("the window is open for 24 hours after the customer's last message", () => {
  assert.deepEqual(routeFromNewest(inbound("a", 23.9, "telnyx"), NOW), {
    provider: "telnyx",
    windowOpen: true,
  })
  assert.deepEqual(routeFromNewest(inbound("a", 24.1), NOW), {
    provider: "meta",
    windowOpen: false,
  })
  assert.deepEqual(routeFromNewest(undefined, NOW), { provider: "meta", windowOpen: false })
})

test("a customer who only wrote to the 305 is answered by the 305 (the 9:13 case)", async () => {
  // Two duplicate contacts, created a second apart, both by the 305.
  const supabase = db({
    crm_contacts: [
      { id: "a", whatsapp_phone: "+573001110003" },
      { id: "b", whatsapp_phone: "+573001110003" },
    ],
    crm_interactions: [
      inbound("a", 13.96, "telnyx"),
      inbound("b", 13.95, "telnyx"),
      // The bot's answers and the shop's echoes are outbound: they don't count.
      { ...inbound("a", 13.9), direction: "outbound" },
    ],
  })
  const route = await resolveWhatsAppRoute(
    supabase,
    { id: "a", whatsapp_phone: "+573001110003" },
    NOW
  )
  assert.deepEqual(route, { provider: "telnyx", windowOpen: true })
})

test("a customer of the old number stays on the old number", async () => {
  const supabase = db({
    crm_contacts: [{ id: "a", whatsapp_phone: "+573001112233" }],
    crm_interactions: [inbound("a", 3)],
  })
  const route = await resolveWhatsAppRoute(
    supabase,
    { id: "a", whatsapp_phone: "+573001112233" },
    NOW
  )
  assert.deepEqual(route, { provider: "meta", windowOpen: true })
})

test("the most recent message decides, whichever number it went to", async () => {
  const phone = "+573001112233"
  const contacts = [{ id: "a", whatsapp_phone: phone }]

  const movedTo305 = db({
    crm_contacts: contacts,
    crm_interactions: [inbound("a", 30), inbound("a", 1, "telnyx")],
  })
  assert.equal(
    (await resolveWhatsAppRoute(movedTo305, contacts[0], NOW)).provider,
    "telnyx"
  )

  const backToOld = db({
    crm_contacts: contacts,
    crm_interactions: [inbound("a", 5, "telnyx"), inbound("a", 2)],
  })
  assert.equal(
    (await resolveWhatsAppRoute(backToOld, contacts[0], NOW)).provider,
    "meta"
  )
})

test("a newer message saved on a duplicate contact counts", async () => {
  const supabase = db({
    crm_contacts: [
      { id: "a", whatsapp_phone: "+573001112233" },
      { id: "dup", whatsapp_phone: "3001112233" },
      { id: "other", whatsapp_phone: "+573009998877" },
    ],
    crm_interactions: [
      inbound("a", 30),
      inbound("dup", 2, "telnyx"),
      inbound("other", 1),
    ],
  })
  const route = await resolveWhatsAppRoute(
    supabase,
    { id: "a", whatsapp_phone: "+573001112233" },
    NOW
  )
  assert.deepEqual(route, { provider: "telnyx", windowOpen: true })
})

test("only WhatsApp messages from the customer open the window", async () => {
  const supabase = db({
    crm_contacts: [{ id: "a", whatsapp_phone: "+573001112233" }],
    crm_interactions: [
      inbound("a", 40, "telnyx"),
      { ...inbound("a", 1), type: "instagram_message" },
      {
        ...inbound("a", 1),
        direction: "outbound",
        channel_metadata: { via: "whatsapp_business_app", provider: "telnyx" },
      },
    ],
  })
  const route = await resolveWhatsAppRoute(
    supabase,
    { id: "a", whatsapp_phone: "+573001112233" },
    NOW
  )
  assert.deepEqual(route, { provider: "telnyx", windowOpen: false })
})

test("someone who never wrote on WhatsApp gets the old number, window closed", async () => {
  const supabase = db({ crm_contacts: [], crm_interactions: [] })
  assert.deepEqual(await resolveWhatsAppRoute(supabase, { id: "a" }, NOW), {
    provider: "meta",
    windowOpen: false,
  })
})

test("a database error is raised, never turned into a guess", async () => {
  const contact = { id: "a", whatsapp_phone: "+573001112233" }
  for (const table of ["crm_contacts", "crm_interactions"]) {
    const supabase = failingOn(table, { crm_contacts: [contact], crm_interactions: [] })
    await assert.rejects(resolveWhatsAppRoute(supabase, contact, NOW), table)
    await assert.rejects(openWindowRoutes(supabase, [contact], NOW), table)
  }
})

test("broadcasts: only open windows, each on its own number", async () => {
  const contacts = [
    { id: "on305", whatsapp_phone: "+573000000001" },
    { id: "onOld", whatsapp_phone: "+573000000002" },
    { id: "stale", whatsapp_phone: "+573000000003" },
    { id: "viaDuplicate", whatsapp_phone: "+573000000004" },
    { id: "instagramOnly", whatsapp_phone: "+573000000005" },
  ]
  const supabase = db({
    crm_contacts: [...contacts, { id: "dup4", whatsapp_phone: "573000000004" }],
    crm_interactions: [
      inbound("on305", 2, "telnyx"),
      inbound("onOld", 20),
      inbound("onOld", 22, "telnyx"),
      inbound("stale", 30, "telnyx"),
      inbound("dup4", 4, "telnyx"),
      { ...inbound("instagramOnly", 1), type: "instagram_message" },
    ],
  })

  const open = await openWindowRoutes(supabase, contacts, NOW)
  assert.deepEqual(
    Object.fromEntries(open),
    {
      on305: { provider: "telnyx", windowOpen: true },
      onOld: { provider: "meta", windowOpen: true },
      viaDuplicate: { provider: "telnyx", windowOpen: true },
    }
  )

  const all = await resolveWhatsAppRoutes(supabase, contacts, NOW)
  assert.deepEqual(all.get("stale"), { provider: "telnyx", windowOpen: false })
  assert.deepEqual(all.get("instagramOnly"), { provider: "meta", windowOpen: false })
  assert.deepEqual(all.get("onOld"), { provider: "meta", windowOpen: true })
  assert.equal(all.size, contacts.length)
})

test("broadcasts: a busy batch still finds the quieter customers", async () => {
  // With one row per read, the first read sees only the busiest customer;
  // the others are looked up one by one.
  const contacts = [
    { id: "busy", whatsapp_phone: "+573000000006" },
    { id: "quiet305", whatsapp_phone: "+573000000007" },
    { id: "quietOld", whatsapp_phone: "+573000000008" },
    { id: "gone", whatsapp_phone: "+573000000009" },
  ]
  const supabase = db({
    crm_contacts: contacts,
    crm_interactions: [
      inbound("busy", 0.5),
      inbound("busy", 1),
      inbound("quiet305", 10, "telnyx"),
      inbound("quietOld", 20),
      inbound("gone", 26, "telnyx"),
    ],
  })

  const open = await openWindowRoutes(supabase, contacts, NOW, { pageSize: 1 })
  assert.deepEqual(Object.fromEntries(open), {
    busy: { provider: "meta", windowOpen: true },
    quiet305: { provider: "telnyx", windowOpen: true },
    quietOld: { provider: "meta", windowOpen: true },
  })
})
