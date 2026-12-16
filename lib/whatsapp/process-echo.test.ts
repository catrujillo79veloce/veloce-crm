// ---------------------------------------------------------------------------
// Tests for messages that leave the shop phone (WhatsApp Business app):
// saved in the thread always; the bot steps back only when a person wrote.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { shouldAIReply, TAKEOVER_EXPIRY_MINUTES } from "@/lib/ai/should-reply"
import {
  INBOUND_WAITS_MS,
  TOUCH_WAITS_MS,
  processBusinessAppEcho,
} from "@/lib/whatsapp/process-echo"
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
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"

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
  assert.ok(theContact(db).ai_paused_at, "timed pause, so it ends on its own")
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

test("a new customer sending two messages at once: the greeting is still automatic", async () => {
  // The app answers the first one; seen in production: 5 s after the first,
  // 2 s after the second.
  const db = world({
    interactions: [customerMessage(0, "wamid.customer-0"), customerMessage(3)],
  })
  assert.equal(await processBusinessAppEcho(db.client, appEcho(GREETING, 5)), "automatic")
})

test("a burst from a new customer, then a long reply from the phone at 27 s: a person", async () => {
  // Messages at 0, 8 and 18 s; the reply is 9 s after the last one, but 27 s
  // after the first, which is the one an automatic message answers.
  const db = world({
    interactions: [
      customerMessage(0, "wamid.customer-0"),
      customerMessage(8, "wamid.customer-8"),
      customerMessage(18, "wamid.customer-18"),
    ],
  })
  let waits = 0
  const reply =
    "Hola, qué gusto saludarte. Sí la tenemos en talla M y L, ¿cuál te sirve más para tu estatura?"
  const outcome = await processBusinessAppEcho(db.client, appEcho(reply, 27), {
    sleep: noWait(() => waits++),
  })
  assert.equal(outcome, "saved")
  assert.equal(theContact(db).ai_enabled, false)
  assert.deepEqual(await shouldAIReply(db.client, CONTACT), {
    ok: false,
    reason: "contact_takeover",
  })
  assert.equal(waits, 0, "decided at once")
})

test("the greeting, then a long quick reply 9 s after the customer: the reply pauses", async () => {
  const db = world({ interactions: [customerMessage()] })
  assert.equal(await processBusinessAppEcho(db.client, appEcho(GREETING, 3, "g")), "automatic")
  const quickReply =
    "Bienvenido a la tienda. Te comparto el catálogo de bicicletas de ruta y de montaña disponible."
  assert.equal(await processBusinessAppEcho(db.client, appEcho(quickReply, 9, "q")), "saved")
  assert.equal(theContact(db).ai_enabled, false)
})

test("the shop writes first, a long text to a quiet customer: pauses without the long wait", async () => {
  const threeDaysAgo = at(-3 * 24 * 3600)
  const db = world({
    contacts: [contact({ updated_at: threeDaysAgo })],
    interactions: [{ ...customerMessage(), occurred_at: threeDaysAgo }],
  })
  let waited = 0
  const outcome = await processBusinessAppEcho(
    db.client,
    appEcho("Hola, tu bici ya está lista en el taller, puedes pasar mañana después de las 10.", 0),
    { sleep: async (ms) => void (waited += ms) }
  )
  assert.equal(outcome, "saved")
  assert.equal(theContact(db).ai_enabled, false)
  assert.ok(
    waited <= TOUCH_WAITS_MS.reduce((a, b) => a + b, 0),
    `only the short check (${waited} ms), not the ${INBOUND_WAITS_MS.reduce((a, b) => a + b, 0)} ms wait for a message`
  )
})

test("the customer's message lands a moment after the greeting: still automatic", async () => {
  // A returning customer (contact untouched for days) whose first message's
  // webhook arrives just after the greeting's, as happened 2 times in 29.
  const db = world({ contacts: [contact({ updated_at: at(-3 * 24 * 3600) })], interactions: [] })
  const sleep = noWait((n) => {
    if (n === 1) theContact(db).updated_at = at(5)
    if (n === 3) db.table("crm_interactions").push(customerMessage())
  })
  assert.equal(await processBusinessAppEcho(db.client, appEcho(GREETING, 3), { sleep }), "automatic")
  assert.equal(theContact(db).ai_enabled, true)
})

test("a returning customer's webhook lands 5 s after the greeting (cold start): still automatic", async () => {
  // Nothing else waits for a contact that already exists, so the short check
  // alone must outlast a late webhook; mistaking the greeting for the shop
  // silences the bot for the whole takeover window.
  const db = world({ contacts: [contact({ updated_at: at(-3 * 24 * 3600) })], interactions: [] })
  let waited = 0
  const sleep = async (ms: number) => {
    const before = waited
    waited += ms
    if (before < 5000 && waited >= 5000) theContact(db).updated_at = at(8)
    if (before < 12000 && waited >= 12000) db.table("crm_interactions").push(customerMessage())
  }
  assert.equal(await processBusinessAppEcho(db.client, appEcho(GREETING, 3), { sleep }), "automatic")
  assert.equal(theContact(db).ai_enabled, true)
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

test("the customer's message is on its way but never shows up: a person, after waiting", async () => {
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
  assert.equal(theContact(db).ai_paused_at, null, "no timer that would turn it back on")
  assert.deepEqual(await shouldAIReply(db.client, CONTACT), {
    ok: false,
    reason: "contact_takeover",
  })
})

test("an ongoing pause restarts its clock with each message from the phone", async () => {
  // Still inside the window, whatever the window is set to.
  const halfwayThrough = new Date(
    Date.now() - Math.floor((TAKEOVER_EXPIRY_MINUTES / 2) * 60_000)
  ).toISOString()
  const db = world({ contacts: [contact({ ai_enabled: false, ai_paused_at: halfwayThrough })] })
  await processBusinessAppEcho(db.client, appEcho("Te confirmo en un rato", 40))
  assert.ok(Date.parse(theContact(db).ai_paused_at) > Date.parse(halfwayThrough))
  assert.deepEqual(await shouldAIReply(db.client, CONTACT), {
    ok: false,
    reason: "contact_takeover",
  })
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

// --- A merge deleting the contact while the shop writes ------------------------

const KEEPER = "contact-keeper"

/**
 * A world whose crm_interactions refuse rows for a contact that no longer
 * exists (the real foreign key), where a merge of the customer's contact into
 * KEEPER happens right as the echo is first saved: after it was looked up.
 * `then` answers the inserts after that one (the retry); real by default.
 */
function mergedWhileSaving(then?: (row: Row) => { code: string; message: string } | null) {
  const db = new FakeSupabase(
    { crm_app_settings: [], crm_contacts: [contact()], crm_interactions: runningConversation() },
    { contactForeignKey: true }
  )
  const from = db.from.bind(db)
  let inserts = 0
  db.from = ((table: string) => {
    const query = from(table)
    if (table !== "crm_interactions") return query
    const insert = query.insert.bind(query)
    query.insert = ((row: Row) => {
      inserts += 1
      if (inserts === 1) {
        // crm_merge_contacts: the copy goes, its history and number move.
        const contacts = db.table("crm_contacts")
        contacts.splice(contacts.findIndex((c) => c.id === CONTACT), 1)
        for (const r of db.table("crm_interactions")) if (r.contact_id === CONTACT) r.contact_id = KEEPER
        contacts.push(contact({ id: KEEPER }))
      } else {
        const error = then?.(row)
        if (error) return Promise.resolve({ data: null, error })
      }
      return insert(row)
    }) as never
    return query
  }) as typeof db.from
  return db
}

async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const { log, error } = console
  console.log = console.error = () => {}
  try {
    return await fn()
  } finally {
    Object.assign(console, { log, error })
  }
}

test("the contact merged away as the shop writes: the message goes to the keeper, which is paused", async () => {
  const db = mergedWhileSaving()
  const outcome = await quietly(() =>
    processBusinessAppEcho(db.client, appEcho("Hola, ya te ayudo yo con la talla", 30))
  )

  assert.equal(outcome, "saved")
  assert.equal(savedEcho(db)?.contact_id, KEEPER)
  assert.equal(savedEcho(db)?.channel_metadata.human_reply, true)
  assert.equal(theContact(db, KEEPER).ai_enabled, false)
  assert.deepEqual(await shouldAIReply(db.client, KEEPER), {
    ok: false,
    reason: "contact_takeover",
  })
})

test("merged away and the second try fails too: not saved, but the bot still steps back", async () => {
  const db = mergedWhileSaving(() => ({ code: "57014", message: "canceling statement due to statement timeout" }))
  const outcome = await quietly(() =>
    processBusinessAppEcho(db.client, appEcho("Hola, ya te ayudo yo con la talla", 30))
  )

  assert.equal(outcome, "skipped")
  assert.equal(savedEcho(db), undefined)
  assert.equal(theContact(db, KEEPER).ai_enabled, false, "a person wrote: the bot must not answer on top")
  assert.deepEqual(await shouldAIReply(db.client, KEEPER), {
    ok: false,
    reason: "contact_takeover",
  })
})

test("merged away, and another delivery of the echo already saved it: a duplicate", async () => {
  const db = mergedWhileSaving((row) => {
    db.table("crm_interactions").push({ ...row, id: "i-other-run" })
    return null
  })
  const outcome = await quietly(() =>
    processBusinessAppEcho(db.client, appEcho("Hola, ya te ayudo yo con la talla", 30))
  )
  assert.equal(outcome, "duplicate")
  assert.equal(
    db.table("crm_interactions").filter((r) => r.channel_message_id === "echo:wamid.echo-1").length,
    1
  )
})

test("a voice note from the phone is saved as a voice note, not as text", async () => {
  // Telnyx sends no media URL for an echo, so there is nothing to download or
  // transcribe — but without the kind the only trace is the placeholder body,
  // and the bot read those words as if the asesor had typed them.
  const db = world()
  const echo = {
    ...appEcho("[audio enviado desde el celular]", 25),
    mediaKind: "audio" as const,
  }
  assert.equal(await processBusinessAppEcho(db.client, echo), "saved")

  const row = savedEcho(db)
  assert.equal(row?.media_type, "audio")
  assert.equal(row?.media_url, undefined, "an echo has no file to point at")
  assert.equal(row?.channel_metadata.human_reply, true)
  // A voice note is a person answering: the bot still steps back.
  assert.equal(theContact(db).ai_enabled, false)
})

test("a text from the phone saves no media kind", async () => {
  const db = world()
  await processBusinessAppEcho(db.client, appEcho("Sí, en talla 53", 25))
  assert.equal(savedEcho(db)?.media_type, null)
})

test("a message to someone the CRM has never seen is not tracked", async () => {
  const db = world({ contacts: [] })
  const echo = { ...appEcho("Hola mamá", 30), to: "+573000000999" }
  assert.equal(await processBusinessAppEcho(db.client, echo), "unknown_contact")
  assert.equal(db.table("crm_interactions").some((r) => r.body === "Hola mamá"), false)
})
