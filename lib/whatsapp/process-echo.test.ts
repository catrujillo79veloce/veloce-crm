// ---------------------------------------------------------------------------
// Tests for messages that leave the shop phone (WhatsApp Business app):
// saved in the thread always; the bot steps back only when a person wrote.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { shouldAIReply } from "@/lib/ai/should-reply"
import { INBOUND_WAITS_MS, processBusinessAppEcho } from "@/lib/whatsapp/process-echo"
import {
  AWAY,
  CONTACT,
  GREETING,
  appEcho,
  at,
  botReply,
  contact,
  customerMessage,
  noWait,
  runningConversation,
  sentBefore,
  world,
} from "@/lib/test-support/whatsapp-world"
import type { FakeSupabase } from "@/lib/test-support/fake-supabase"

const savedEcho = (db: FakeSupabase, id = "1") =>
  db.table("crm_interactions").find((r) => r.channel_message_id === `echo:wamid.echo-${id}`)
const theContact = (db: FakeSupabase, id = CONTACT) =>
  db.table("crm_contacts").find((c) => c.id === id)!

test("the app's automatic greeting is kept in the thread but does not pause the bot", async () => {
  const db = world()
  const outcome = await processBusinessAppEcho(db.client, appEcho(GREETING, 3), {
    sleep: noWait(),
  })

  assert.equal(outcome, "automatic")
  const row = savedEcho(db)
  assert.equal(row?.body, GREETING)
  assert.equal(row?.contact_id, CONTACT)
  assert.equal(row?.channel_metadata.automated, true)
  assert.equal(row?.channel_metadata.human_reply, undefined)
  assert.equal(theContact(db).ai_enabled, true)
  assert.deepEqual(await shouldAIReply(db.client, CONTACT), { ok: true })
})

test("greeting and away message together: neither pauses the bot", async () => {
  const db = world()
  assert.equal(await processBusinessAppEcho(db.client, appEcho(GREETING, 2, "a")), "automatic")
  assert.equal(await processBusinessAppEcho(db.client, appEcho(AWAY, 3, "b")), "automatic")
  assert.deepEqual(await shouldAIReply(db.client, CONTACT), { ok: true })
})

test("a person answering from the phone pauses the bot", async () => {
  const db = world()
  const outcome = await processBusinessAppEcho(
    db.client,
    appEcho("Hola! claro que sí, ¿qué talla usas?", 25)
  )

  assert.equal(outcome, "saved")
  assert.equal(savedEcho(db)?.channel_metadata.human_reply, true)
  assert.equal(savedEcho(db)?.channel_metadata.automated, undefined)
  assert.equal(theContact(db).ai_enabled, false)
  assert.ok(theContact(db).ai_paused_at, "timed pause, so it ends after 30 min")
  assert.deepEqual(await shouldAIReply(db.client, CONTACT), {
    ok: false,
    reason: "contact_takeover",
  })
})

test("a person pasting the greeting text later still pauses the bot", async () => {
  const db = world()
  const outcome = await processBusinessAppEcho(db.client, appEcho(GREETING, 25), {
    sleep: noWait(),
  })
  assert.equal(outcome, "saved")
  assert.equal(theContact(db).ai_enabled, false)
})

test("a person replying fast with a short text pauses the bot", async () => {
  const db = world()
  assert.equal(await processBusinessAppEcho(db.client, appEcho("Hola claro que sí", 8)), "saved")
  assert.equal(theContact(db).ai_enabled, false)
})

test("mid-conversation, a long text pasted 5 s after the customer wrote is a person", async () => {
  // The same text as the greeting, even: the conversation is not starting.
  const db = world({ interactions: [...sentBefore(GREETING, 14), ...runningConversation()] })
  let waits = 0
  const outcome = await processBusinessAppEcho(db.client, appEcho(GREETING, 5), {
    sleep: noWait(() => waits++),
  })
  assert.equal(outcome, "saved")
  assert.equal(savedEcho(db)?.channel_metadata.human_reply, true)
  assert.equal(theContact(db).ai_enabled, false)
  assert.equal(waits, 0, "decided at once, without waiting")
})

test("a long fast text after the customer wrote minutes ago (no answer yet) is a person", async () => {
  const db = world({
    interactions: [customerMessage(-180, "wamid.customer-0"), customerMessage()],
  })
  assert.equal(await processBusinessAppEcho(db.client, appEcho(GREETING, 4)), "saved")
  assert.equal(theContact(db).ai_enabled, false)
})

test("a long fast text after a person already wrote today is a person", async () => {
  const db = world({
    interactions: [
      {
        contact_id: CONTACT,
        type: "whatsapp_message",
        direction: "outbound",
        body: "Hola, ¿cómo te fue con la bici?",
        channel_metadata: { human_reply: true, via: "whatsapp_business_app" },
        occurred_at: at(-3 * 3600),
      },
      customerMessage(),
    ],
  })
  assert.equal(await processBusinessAppEcho(db.client, appEcho(GREETING, 4)), "saved")
  assert.equal(theContact(db).ai_enabled, false)
})

test("a few quick messages from a new customer still count as the start", async () => {
  const db = world({
    interactions: [customerMessage(-20, "wamid.customer-0"), customerMessage()],
  })
  assert.equal(await processBusinessAppEcho(db.client, appEcho(GREETING, 3)), "automatic")
})

test("yesterday's conversation does not count: over 24 h ago it starts again", async () => {
  const db = world({
    interactions: [
      customerMessage(-30 * 3600, "wamid.customer-0"),
      { ...botReply(0), occurred_at: at(-30 * 3600 + 20) },
      customerMessage(),
    ],
  })
  assert.equal(await processBusinessAppEcho(db.client, appEcho(GREETING, 3)), "automatic")
})

test("a brand-new greeting nobody else got yet is automatic from its first customer", async () => {
  const db = world({ interactions: [customerMessage()] })
  assert.equal(await processBusinessAppEcho(db.client, appEcho(GREETING, 3)), "automatic")
  assert.equal(theContact(db).ai_enabled, true)
})

test("the customer's message saved a moment after the greeting arrives: still automatic", async () => {
  // Both travel in separate webhooks; here the customer's is saved late.
  const db = world({ interactions: [...sentBefore(GREETING, 14)] })
  const sleep = noWait((n) => {
    if (n === 1) db.table("crm_interactions").push(customerMessage())
  })

  const outcome = await processBusinessAppEcho(db.client, appEcho(GREETING, 3), { sleep })
  assert.equal(outcome, "automatic")
  assert.equal(theContact(db).ai_enabled, true)
})

test("a photo as the first message, saved ~15 s late: the greeting is still automatic", async () => {
  // The photo is downloaded and described before it is saved; what counts is
  // when it was sent (WhatsApp time), not when it was saved.
  const db = world({ interactions: [] })
  let waited = 0
  const sleep = async (ms: number) => {
    waited += ms
    if (waited >= 12_000 && !db.table("crm_interactions").some((r) => r.direction === "inbound")) {
      db.table("crm_interactions").push({
        ...customerMessage(),
        body: "",
        media_type: "image",
        created_at: at(16),
      })
    }
  }
  const outcome = await processBusinessAppEcho(db.client, appEcho(GREETING, 4), { sleep })
  assert.equal(outcome, "automatic")
  assert.equal(theContact(db).ai_enabled, true)
})

test("a brand-new customer's contact created a moment after the greeting arrives", async () => {
  const db = world({ contacts: [], interactions: [...sentBefore(GREETING, 14)] })
  const sleep = noWait((n) => {
    if (n === 1) {
      db.table("crm_contacts").push(contact())
      db.table("crm_interactions").push(customerMessage())
    }
  })

  const outcome = await processBusinessAppEcho(db.client, appEcho(GREETING, 3), { sleep })
  assert.equal(outcome, "automatic")
  assert.equal(savedEcho(db)?.contact_id, CONTACT, "kept in the customer's thread")
})

test("no customer message ever shows up: treated as a person", async () => {
  const db = world({ interactions: [...sentBefore(GREETING, 14)] })
  let waits = 0
  const outcome = await processBusinessAppEcho(db.client, appEcho(GREETING, 3), {
    sleep: noWait(() => waits++),
  })
  assert.equal(outcome, "saved")
  assert.equal(waits, INBOUND_WAITS_MS.length, "looked again a few times before deciding")
  assert.equal(theContact(db).ai_enabled, false)
})

test("a short message from the phone never waits", async () => {
  const db = world()
  let waits = 0
  await processBusinessAppEcho(db.client, appEcho("Ya te mando fotos", 30), {
    sleep: noWait(() => waits++),
  })
  assert.equal(waits, 0)
})

test("a photo sent from the phone right after the customer wrote pauses the bot", async () => {
  const photo = "[image enviado desde el celular]"
  const db = world({
    interactions: [...sentBefore(photo, 12), customerMessage()],
  })
  assert.equal(await processBusinessAppEcho(db.client, appEcho(photo, 3)), "saved")
  assert.equal(theContact(db).ai_enabled, false)
})

test("switched off by hand: a message from the phone keeps it off for good", async () => {
  const db = world({ contacts: [contact({ ai_enabled: false, ai_paused_at: null })] })
  assert.equal(await processBusinessAppEcho(db.client, appEcho("Listo, te espero", 40)), "saved")

  assert.equal(theContact(db).ai_enabled, false)
  assert.equal(theContact(db).ai_paused_at, null, "no 30-minute timer that would turn it back on")
  assert.deepEqual(await shouldAIReply(db.client, CONTACT), {
    ok: false,
    reason: "contact_takeover",
  })
})

test("an ongoing pause restarts its 30 minutes with each message from the phone", async () => {
  const twentyMinutesAgo = new Date(Date.now() - 20 * 60_000).toISOString()
  const db = world({ contacts: [contact({ ai_enabled: false, ai_paused_at: twentyMinutesAgo })] })
  await processBusinessAppEcho(db.client, appEcho("Te confirmo en un rato", 40))
  assert.ok(Date.parse(theContact(db).ai_paused_at) > Date.parse(twentyMinutesAgo))
})

test("a customer saved twice: a person's message pauses both copies", async () => {
  const db = world({
    contacts: [contact(), contact({ id: "contact-copy", updated_at: at(0) })],
  })
  await processBusinessAppEcho(db.client, appEcho("Hola, sí la tenemos", 30))
  assert.equal(theContact(db).ai_enabled, false)
  assert.equal(theContact(db, "contact-copy").ai_enabled, false)
})

test("the same echo delivered twice is saved once", async () => {
  const db = world()
  await processBusinessAppEcho(db.client, appEcho("Hola", 30))
  assert.equal(await processBusinessAppEcho(db.client, appEcho("Hola", 30)), "duplicate")
})

test("a message to someone the CRM has never seen is not tracked", async () => {
  const db = world({ contacts: [] })
  const echo = { ...appEcho("Hola mamá", 30), to: "+573000000999" }
  assert.equal(await processBusinessAppEcho(db.client, echo), "unknown_contact")
  assert.equal(db.table("crm_interactions").some((r) => r.body === "Hola mamá"), false)
})
