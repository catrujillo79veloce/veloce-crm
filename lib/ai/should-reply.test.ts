// ---------------------------------------------------------------------------
// Tests for the reply gate: the takeover timer, the switch that never expires,
// and the global pause.
//
// The timer is the one number a customer feels directly — how long the bot
// stays quiet after someone from the shop writes — so the boundary is pinned
// here rather than left to the tests of the paths that call this.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  pauseAIForContact,
  shouldAIReply,
  TAKEOVER_EXPIRY_MINUTES,
} from "@/lib/ai/should-reply"
import { FakeSupabase } from "@/lib/test-support/fake-supabase"

const CONTACT = "contact-1"

const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString()

function db(contact: Record<string, unknown> = {}, globallyPaused = false) {
  return new FakeSupabase({
    crm_contacts: [
      {
        id: CONTACT,
        whatsapp_phone: "+573001110040", // made up
        ai_enabled: true,
        ai_paused_at: null,
        ...contact,
      },
    ],
    crm_app_settings: [{ key: "ai_globally_paused", value: globallyPaused }],
  })
}

const theContact = (fake: FakeSupabase) =>
  fake.table("crm_contacts").find((c) => c.id === CONTACT)!

test("nothing in the way: the bot answers", async () => {
  assert.deepEqual(await shouldAIReply(db().client, CONTACT), { ok: true })
})

test("a pause still inside the window keeps the bot quiet", async () => {
  const fake = db({ ai_enabled: false, ai_paused_at: minutesAgo(TAKEOVER_EXPIRY_MINUTES - 1) })
  assert.deepEqual(await shouldAIReply(fake.client, CONTACT), {
    ok: false,
    reason: "contact_takeover",
  })
  // Still paused: the gate must not clear a pause it is honouring.
  assert.equal(theContact(fake).ai_enabled, false)
})

test("once the window is over the bot answers again, and the pause is cleared", async () => {
  const fake = db({ ai_enabled: false, ai_paused_at: minutesAgo(TAKEOVER_EXPIRY_MINUTES + 1) })
  assert.deepEqual(await shouldAIReply(fake.client, CONTACT), { ok: true })
  assert.equal(theContact(fake).ai_enabled, true)
  assert.equal(theContact(fake).ai_paused_at, null)
})

test("the window is the one Carlos agreed to", async () => {
  // Changing this is a decision for the shop, not a refactor: it is how long a
  // customer waits after an asesor's last message.
  assert.equal(TAKEOVER_EXPIRY_MINUTES, 15)
})

test("switched off by hand: no timestamp, so it never expires", async () => {
  const fake = db()
  await pauseAIForContact(fake.client, CONTACT, { manual: true })
  assert.equal(theContact(fake).ai_paused_at, null)
  assert.deepEqual(await shouldAIReply(fake.client, CONTACT), {
    ok: false,
    reason: "contact_takeover",
  })
})

test("writing to a customer the bot is switched off for does not start a timer", async () => {
  const fake = db({ ai_enabled: false, ai_paused_at: null })
  await pauseAIForContact(fake.client, CONTACT)
  assert.equal(theContact(fake).ai_paused_at, null, "would turn the bot back on")
})

test("a human message restarts the clock from zero", async () => {
  const almostOver = minutesAgo(TAKEOVER_EXPIRY_MINUTES - 1)
  const fake = db({ ai_enabled: false, ai_paused_at: almostOver })
  await pauseAIForContact(fake.client, CONTACT)
  assert.ok(Date.parse(theContact(fake).ai_paused_at as string) > Date.parse(almostOver))
})

test("the global switch stops the bot for everyone", async () => {
  assert.deepEqual(await shouldAIReply(db({}, true).client, CONTACT), {
    ok: false,
    reason: "global_pause",
  })
})

test("a contact that cannot be read keeps the bot quiet (fails closed)", async () => {
  const fake = db()
  assert.deepEqual(await shouldAIReply(fake.client, "no-such-contact"), {
    ok: false,
    reason: "contact_unreadable",
  })
})
