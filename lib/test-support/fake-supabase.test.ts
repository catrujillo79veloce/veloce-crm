// ---------------------------------------------------------------------------
// Tests for the fake database itself: it must refuse what the real one
// refuses (the unique indexes of crm_contacts, and on request the foreign key
// of crm_interactions), or the tests built on it prove nothing.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { FakeSupabase } from "@/lib/test-support/fake-supabase"

test("a second contact with the same WhatsApp address, in any stored form, is refused", async () => {
  const db = new FakeSupabase({ crm_contacts: [{ id: "a", whatsapp_phone: "+573000000201" }] })
  for (const form of ["+573000000201", "573000000201", "3000000201"]) {
    const { data, error } = await db.client
      .from("crm_contacts")
      .insert({ whatsapp_phone: form })
      .select("id")
      .single()
    assert.equal(data, null)
    assert.equal(error?.code, "23505", form)
    assert.match(error?.message ?? "", /"crm_contacts_whatsapp_key_unique"/)
  }
  // A hidden-number id and its old digits-only form are one address too.
  await db.client.from("crm_contacts").insert({ whatsapp_phone: "CO.3312345678900001" })
  const legacy = await db.client.from("crm_contacts").insert({ whatsapp_phone: "3312345678900001" })
  assert.equal(legacy.error?.code, "23505")
  assert.equal(db.table("crm_contacts").length, 2)
})

test("instagram_id and facebook_id are unique; empty values are not indexed", async () => {
  const db = new FakeSupabase({ crm_contacts: [{ id: "a", instagram_id: "ig-1", facebook_id: "fb-1" }] })
  const ig = await db.client.from("crm_contacts").insert({ instagram_id: "ig-1" })
  assert.match(ig.error?.message ?? "", /"crm_contacts_instagram_id_unique"/)
  const fb = await db.client.from("crm_contacts").insert({ facebook_id: "fb-1" })
  assert.match(fb.error?.message ?? "", /"crm_contacts_facebook_id_unique"/)
  for (const empty of [{}, { instagram_id: "" }, { facebook_id: null, whatsapp_phone: "" }, { instagram_id: "" }]) {
    assert.equal((await db.client.from("crm_contacts").insert(empty)).error, null)
  }
})

test("a batch with two rows of one customer is refused whole", async () => {
  const db = new FakeSupabase({ crm_contacts: [] })
  const { error } = await db.client
    .from("crm_contacts")
    .insert([{ instagram_id: "ig-2" }, { instagram_id: "ig-2" }])
  assert.equal(error?.code, "23505")
  assert.equal(db.table("crm_contacts").length, 0)
})

test("an update that would take another contact's identifier is refused and changes nothing", async () => {
  const db = new FakeSupabase({
    crm_contacts: [
      { id: "a", whatsapp_phone: "+573000000202" },
      { id: "b", whatsapp_phone: "+573000000203" },
    ],
  })
  const { error } = await db.client
    .from("crm_contacts")
    .update({ whatsapp_phone: "573000000202", first_name: "X" })
    .eq("id", "b")
  assert.equal(error?.code, "23505")
  assert.equal(db.table("crm_contacts")[1].whatsapp_phone, "+573000000203")
  assert.equal(db.table("crm_contacts")[1].first_name, undefined)
  // Rewriting a contact's own address in another form is fine.
  const own = await db.client.from("crm_contacts").update({ whatsapp_phone: "573000000202" }).eq("id", "a")
  assert.equal(own.error, null)
})

test("copies seeded from before the index can still be updated on other columns", async () => {
  const db = new FakeSupabase({
    crm_contacts: [
      { id: "a", whatsapp_phone: "+573000000204", ai_enabled: true },
      { id: "b", whatsapp_phone: "573000000204", ai_enabled: true },
    ],
  })
  const { error } = await db.client.from("crm_contacts").update({ ai_enabled: false }).in("id", ["a", "b"])
  assert.equal(error, null)
  assert.deepEqual(db.table("crm_contacts").map((c) => c.ai_enabled), [false, false])
})

test("the contact foreign key of a message: off unless asked for", async () => {
  const loose = new FakeSupabase({ crm_contacts: [] })
  assert.equal((await loose.client.from("crm_interactions").insert({ contact_id: "nobody" })).error, null)

  const strict = new FakeSupabase({ crm_contacts: [{ id: "c-1" }] }, { contactForeignKey: true })
  const orphan = await strict.client.from("crm_interactions").insert({ contact_id: "nobody" })
  assert.equal(orphan.error?.code, "23503")
  assert.equal((await strict.client.from("crm_interactions").insert({ contact_id: "c-1" })).error, null)
  assert.equal(strict.table("crm_interactions").length, 1)
})

test("order by several columns, range pages, and not-in with PostgREST's list text", async () => {
  const db = new FakeSupabase({
    t: [
      { k: "b", n: 1, status: "won" },
      { k: "a", n: 2, status: "new" },
      { k: "a", n: 1, status: "lost" },
      { k: "c", n: 3, status: "contacted" },
    ],
  })
  const sorted = await db.client
    .from("t")
    .select("*")
    .order("k", { ascending: true })
    .order("n", { ascending: false })
  assert.deepEqual(
    (sorted.data as { k: string; n: number }[]).map((r) => `${r.k}${r.n}`),
    ["a2", "a1", "b1", "c3"]
  )
  const page = await db.client.from("t").select("*").order("n").order("k").range(1, 2)
  assert.deepEqual(
    (page.data as { k: string; n: number }[]).map((r) => `${r.k}${r.n}`),
    ["b1", "a2"]
  )
  const open = await db.client.from("t").select("*").not("status", "in", "(won,lost)")
  assert.deepEqual(
    (open.data as { status: string }[]).map((r) => r.status),
    ["new", "contacted"]
  )
})
