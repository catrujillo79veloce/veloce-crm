// ---------------------------------------------------------------------------
// Tests for the inbox's bot switch: it acts on every copy of the customer.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { switchBotForCustomer } from "@/lib/inbox/bot-switch"
import { FakeSupabase } from "@/lib/test-support/fake-supabase"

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
