// ---------------------------------------------------------------------------
// Tests for the inbox's bot switch: it acts on every copy of the customer.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { switchBotFollowingMerge, switchBotForCustomer } from "@/lib/inbox/bot-switch"
import { FakeSupabase } from "@/lib/test-support/fake-supabase"
import { mergeLog, stubClient } from "@/lib/test-support/client-stubs"

// Made-up phones.
function db() {
  return new FakeSupabase({
    crm_contacts: [
      { id: "copy-a", whatsapp_phone: "+573001110020", ai_enabled: true, ai_paused_at: null },
      { id: "copy-b", whatsapp_phone: "573001110020", ai_enabled: true, ai_paused_at: null },
      { id: "someone-else", whatsapp_phone: "+573001110021", ai_enabled: true, ai_paused_at: null },
      { id: "instagram-only", whatsapp_phone: null, ai_enabled: true, ai_paused_at: null },
    ],
  })
}

const state = (fake: FakeSupabase) =>
  Object.fromEntries(
    fake.table("crm_contacts").map((c) => [c.id, [c.ai_enabled, c.ai_paused_at]])
  )

test("switching the bot off on one copy switches it off on both, for good", async () => {
  const fake = db()
  assert.deepEqual(await switchBotForCustomer(fake.client, "copy-a", false), ["copy-a", "copy-b"])
  assert.deepEqual(state(fake), {
    "copy-a": [false, null],
    "copy-b": [false, null],
    "someone-else": [true, null],
    "instagram-only": [true, null],
  })
})

test("switching it back on, from either copy, turns both on", async () => {
  const fake = db()
  await switchBotForCustomer(fake.client, "copy-a", false)
  await switchBotForCustomer(fake.client, "copy-b", true)
  assert.equal(state(fake)["copy-a"][0], true)
  assert.equal(state(fake)["copy-b"][0], true)
})

test("a contact without WhatsApp is switched alone", async () => {
  const fake = db()
  assert.deepEqual(await switchBotForCustomer(fake.client, "instagram-only", false), [
    "instagram-only",
  ])
  assert.equal(state(fake)["copy-a"][0], true)
})

// --- switchBotFollowingMerge (the inbox switch on a contact merged away) ----

const KEEPER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const KEEPER_COPY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const MERGED = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
const NEVER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"

function afterMerge() {
  const fake = new FakeSupabase({
    crm_contacts: [
      { id: KEEPER, whatsapp_phone: "+573001110070", ai_enabled: true, ai_paused_at: null },
      { id: KEEPER_COPY, whatsapp_phone: "573001110070", ai_enabled: true, ai_paused_at: null },
    ],
  })
  const { client } = stubClient(fake, { rpc: mergeLog({ [MERGED]: KEEPER }) })
  return { fake, client: client as unknown as FakeSupabase["client"] }
}

test("switching off a contact merged away switches off the one that kept the customer", async () => {
  const { fake, client } = afterMerge()
  assert.deepEqual(await switchBotFollowingMerge(client, MERGED, false), {
    ok: true,
    contactId: KEEPER,
    mergedInto: KEEPER,
    copies: [KEEPER, KEEPER_COPY],
  })
  assert.deepEqual(state(fake), { [KEEPER]: [false, null], [KEEPER_COPY]: [false, null] })
})

test("a contact that exists is switched as before", async () => {
  const { fake, client } = afterMerge()
  const outcome = await switchBotFollowingMerge(client, KEEPER, false)
  assert.equal(outcome.ok && outcome.mergedInto, null)
  assert.equal(state(fake)[KEEPER][0], false)
})

test("a contact gone and never merged is not found, and nothing changes", async () => {
  const { fake, client } = afterMerge()
  assert.deepEqual(await switchBotFollowingMerge(client, NEVER, false), {
    ok: false,
    reason: "not_found",
  })
  assert.equal(state(fake)[KEEPER][0], true)
})

test("a merge whose survivor was deleted later is not found either", async () => {
  const { fake, client } = afterMerge()
  fake.table("crm_contacts").splice(0, fake.table("crm_contacts").length)
  assert.deepEqual(await switchBotFollowingMerge(client, MERGED, false), {
    ok: false,
    reason: "not_found",
  })
})
