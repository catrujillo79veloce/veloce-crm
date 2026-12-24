// ---------------------------------------------------------------------------
// Tests for the last look before the bot's WhatsApp reply goes out.
//
// The bot checks the pause, then spends ~10 s (up to ~40 s with a photo)
// writing its answer. These tests play what can happen in between, in the
// same order as production, against an in-memory database.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { replyStillWanted } from "@/lib/ai/reply-guards"
import { pauseAIForContact, shouldAIReply } from "@/lib/ai/should-reply"
import { processBusinessAppEcho } from "@/lib/whatsapp/process-echo"
import {
  CONTACT,
  CUSTOMER_MESSAGE_ID,
  GREETING,
  appEcho,
  customerMessage,
  noWait,
  world,
} from "@/lib/test-support/whatsapp-world"

const lastLook = (db: ReturnType<typeof world>) =>
  replyStillWanted(db.client, CONTACT, "whatsapp_message", CUSTOMER_MESSAGE_ID)

test("a person answers from the phone while the bot is writing: the bot sends nothing", async () => {
  const db = world()
  assert.deepEqual(await shouldAIReply(db.client, CONTACT), { ok: true }) // bot starts writing

  await processBusinessAppEcho(db.client, appEcho("Hola! sí hay en talla M", 8))

  assert.deepEqual(await lastLook(db), { ok: false, reason: "contact_takeover" })
})

test("the app's automatic greeting meanwhile does not stop the bot's reply", async () => {
  const db = world()
  assert.deepEqual(await shouldAIReply(db.client, CONTACT), { ok: true })

  await processBusinessAppEcho(db.client, appEcho(GREETING, 3), { sleep: noWait() })

  assert.deepEqual(await lastLook(db), { ok: true })
})

test("the bot is switched off by hand meanwhile: nothing is sent", async () => {
  const db = world()
  assert.deepEqual(await shouldAIReply(db.client, CONTACT), { ok: true })

  await pauseAIForContact(db.client, CONTACT, { manual: true })

  assert.deepEqual(await lastLook(db), { ok: false, reason: "contact_takeover" })
})

test("the bot is paused for everyone meanwhile: nothing is sent", async () => {
  const db = world()
  db.table("crm_app_settings").push({ key: "ai_globally_paused", value: true })
  assert.deepEqual(await lastLook(db), { ok: false, reason: "global_pause" })
})

test("the customer writes again meanwhile: the newer message's run answers", async () => {
  const db = world()
  db.table("crm_interactions").push(customerMessage(5, "wamid.customer-2"))
  assert.deepEqual(await lastLook(db), { ok: false, reason: "newer_message" })
})

test("nothing happened meanwhile: the reply goes out", async () => {
  assert.deepEqual(await lastLook(world()), { ok: true })
})

test("3 photos and a video in a row: exactly one run answers, the newest photo's", async () => {
  const { isLatestInbound } = await import("@/lib/ai/reply-guards")
  const { world, customerMessage, CONTACT } = await import("@/lib/test-support/whatsapp-world")
  const photo = (s: number, id: string) => ({ ...customerMessage(s, id), body: "", media_type: "image" })
  const db = world({
    interactions: [
      photo(0, "p1"),
      photo(0, "p2"),
      photo(1, "p3"),
      { ...customerMessage(1, "v1"), body: "", media_type: "video" },
    ],
  })
  const answers = []
  for (const id of ["p1", "p2", "p3", "v1"]) {
    if (await isLatestInbound(db.client, CONTACT, "whatsapp_message", id)) answers.push(id)
  }
  assert.deepEqual(answers, ["p3"])
})

test("a video on its own is still answered", async () => {
  const { isLatestInbound } = await import("@/lib/ai/reply-guards")
  const { world, customerMessage, CONTACT } = await import("@/lib/test-support/whatsapp-world")
  const db = world({
    interactions: [
      { ...customerMessage(-600, "old-text") },
      { ...customerMessage(0, "v1"), body: "", media_type: "video" },
    ],
  })
  assert.equal(await isLatestInbound(db.client, CONTACT, "whatsapp_message", "v1"), true)
  assert.equal(await isLatestInbound(db.client, CONTACT, "whatsapp_message", "old-text"), false)
})
