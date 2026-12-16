// ---------------------------------------------------------------------------
// Tests for "respuestas pendientes": the bot picking up a chat the shop left
// half-finished (lib/ai/owed-replies.ts).
//
// The fixtures are the two real customers this was written for, both from the
// first week on the 305. Phones and ids here are made up; the shapes of the
// messages are not.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  decideOwedReply,
  isClosingOnly,
  runOwedReplies,
  unreadableFromThePhone,
  withinWritingHours,
  writtenByAPerson,
  MIN_AGE_MINUTES,
  type OwedRepliesDeps,
  type ThreadRow,
} from "@/lib/ai/owed-replies"
import { FakeSupabase } from "@/lib/test-support/fake-supabase"
import type { sendBotReply } from "@/lib/whatsapp/process-inbound"

const NOW = new Date("2026-12-16T18:00:00Z") // 1:00 PM Colombia
const CONTACT = "contact-1"
const PHONE = "+573001110080" // made up

const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString()

/**
 * The same, but off the REAL clock.
 *
 * Most of this file runs against the fixed NOW above, which `decideOwedReply`
 * and `runOwedReplies` take as an argument. `shouldAIReply` does not: a pause
 * is measured against the system clock, as it must be in production. Writing a
 * pause with `ago()` therefore only looked recent while the real time of day
 * happened to be near 1 PM Colombia — after that the pause read as hours old,
 * the window counted as expired and the test flipped. A clock mixed with a
 * fixed date is a test that passes by time of day.
 */
const reallyAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString()

// --- Row builders -----------------------------------------------------------

function customer(body: string, minutesAgo: number, extra: Partial<ThreadRow> = {}): ThreadRow {
  return {
    direction: "inbound",
    body,
    occurred_at: ago(minutesAgo),
    contact_id: CONTACT,
    channel_message_id: `in-${minutesAgo}-${body.slice(0, 6)}`,
    channel_metadata: { provider: "telnyx" },
    ...extra,
  }
}

/** A message the shop typed on the phone: it comes back as an echo. */
function shopPhone(body: string, minutesAgo: number, extra: Partial<ThreadRow> = {}): ThreadRow {
  return {
    direction: "outbound",
    body,
    occurred_at: ago(minutesAgo),
    contact_id: CONTACT,
    channel_message_id: `echo:${minutesAgo}`,
    channel_metadata: { provider: "telnyx", human_reply: true, via: "whatsapp_business_app" },
    ...extra,
  }
}

function botReply(body: string, minutesAgo: number): ThreadRow {
  return {
    direction: "outbound",
    body,
    occurred_at: ago(minutesAgo),
    contact_id: CONTACT,
    channel_metadata: { provider: "telnyx", ai_generated: true },
  }
}

// ---------------------------------------------------------------------------
// isClosingOnly — the six real strings
// ---------------------------------------------------------------------------

test("the real closing messages are recognised as closings", () => {
  for (const text of [
    "Mil gracias ✨✨",
    "Ok muchas gracias",
    "Vale",
    "A bueno muchas gracias",
    "Gracias 🙏",
    "👍",
    "Listo, muchas gracias",
    "dale",
    "bueno",
  ]) {
    assert.equal(isClosingOnly(text), true, text)
  }
})

test("a question wearing a thank-you is not a closing message", () => {
  for (const text of [
    "Gracias, y la talla 53 la tienen?",
    "Necesito una d 2nda mano",
    "Está muy linda",
    "ok y cuanto vale",
    "Listo, me la separas?",
  ]) {
    assert.equal(isClosingOnly(text), false, text)
  }
})

// ---------------------------------------------------------------------------
// Who wrote the previous message
// ---------------------------------------------------------------------------

test("a person's message is recognised however they sent it", () => {
  assert.equal(writtenByAPerson(shopPhone("Hola", 60)), true, "from the phone")
  assert.equal(
    writtenByAPerson({ ...botReply("Hola", 60), team_member_id: "member-1" }),
    true,
    "from the inbox"
  )
  assert.equal(
    writtenByAPerson({
      ...botReply("Hola", 60),
      channel_metadata: { via: "admin_whatsapp_reply" },
    }),
    true,
    "replying to an alert"
  )
})

test("a campaign or a review request is not a person", () => {
  for (const channel_metadata of [
    { campaign_id: "c1", marketing: true },
    { review_request: true },
    { ai_generated: true },
    {},
  ]) {
    assert.equal(writtenByAPerson({ ...botReply("Hola", 60), channel_metadata }), false)
  }
})

test("a voice note from the phone is seen even though its media_type is null", () => {
  // This is the real row shape: no media_type, no media_url, a placeholder body.
  assert.equal(unreadableFromThePhone(shopPhone("[audio enviado desde el celular]", 60)), true)
  assert.equal(unreadableFromThePhone(shopPhone("[video enviado desde el celular]", 60)), true)
  assert.equal(
    unreadableFromThePhone({ ...shopPhone("", 60), media_type: "audio", transcription: null }),
    true,
    "an untranscribed voice note from the inbox"
  )
  assert.equal(
    unreadableFromThePhone({
      ...shopPhone("", 60),
      media_type: "audio",
      transcription: "Te la dejo en 8 millones",
    }),
    false,
    "transcribed: the bot can read it"
  )
  assert.equal(
    unreadableFromThePhone(shopPhone("[image enviado desde el celular]", 60)),
    false,
    "a photo says nothing the bot could contradict"
  )
})

test("a quote sent as a document stops the cron too", () => {
  // Measured over the first five days of coexistence: every document sent from
  // the phone (5 of 5) got a customer reply, the highest rate of any kind. From
  // a bike shop a document is a quote — prices, components, delivery — which is
  // exactly what the bot would contradict from the catalog while feeling sure.
  assert.equal(unreadableFromThePhone(shopPhone("[document enviado desde el celular]", 60)), true)
  assert.equal(unreadableFromThePhone(shopPhone("[archivo enviado desde el celular]", 60)), true)
  // A location or a contact card used to be saved blank and vanished entirely.
  assert.equal(unreadableFromThePhone(shopPhone("[location enviado desde el celular]", 60)), true)
  assert.equal(unreadableFromThePhone(shopPhone("[contacts enviado desde el celular]", 60)), true)
  // And the new shape, where the kind is stored instead of guessed.
  assert.equal(
    unreadableFromThePhone({ ...shopPhone("", 60), media_type: "document" }),
    true
  )
  // A sticker is not worth holding a chat over.
  assert.equal(unreadableFromThePhone(shopPhone("[sticker enviado desde el celular]", 60)), false)
})

test("the alert names what the asesor actually sent", () => {
  const decision = decideOwedReply(
    [
      customer("y ese precio incluye el envio?", 50),
      shopPhone("[document enviado desde el celular]", 70),
      customer("me pasas la cotizacion?", 80),
    ],
    NOW
  )
  assert.equal(decision.send, false)
  if (decision.send !== false) return
  assert.equal(decision.reason, "asesor_voice_note")
  assert.match(decision.alert ?? "", /Le enviaste un documento/)
  assert.ok(!(decision.alert ?? "").includes("en el audio"))
})

// ---------------------------------------------------------------------------
// decideOwedReply — the two real threads
// ---------------------------------------------------------------------------

/** Why the bot did NOT answer this thread (fails loudly if it would have). */
function refusal(thread: ThreadRow[], now: Date = NOW): string {
  const decision = decideOwedReply(thread, now)
  assert.equal(decision.send, false, "expected a refusal")
  return decision.send === false ? decision.reason : ""
}

test("the financing customer: he sent his documents and nobody answered", () => {
  const thread = [
    customer("3001234567", 180),
    customer("correo@ejemplo.com", 180),
    customer("Juan Perez 1012345678", 181),
    shopPhone("Me regalas nombre completo cedula y telefono y correo electronico", 182),
    botReply("Claro, te cuento de la financiación", 190),
  ]
  const decision = decideOwedReply(thread, NOW)
  assert.equal(decision.send, true)
  assert.equal(decision.send && decision.contactId, CONTACT)
})

test("the second-hand bike customer: a burst that ends in 'Gracias 🙏' is still a request", () => {
  // The real thread, with the shop's voice note replaced by a readable
  // message: the customer asked for a used bike for his son and said thanks
  // six seconds later. Judging only his last message skips him for good.
  const thread = [
    customer("Gracias 🙏", 120),
    customer("Pami hijo", 120),
    customer("Necesito una d 2nda mano", 121),
    shopPhone("Con mucho gusto, ya te cuento", 122),
  ]
  const decision = decideOwedReply(thread, NOW)
  assert.equal(decision.send, true, "the burst has a real question in it")
})

test("the same thread as it really was: the shop's voice note stops the bot and calls a person", () => {
  const thread = [
    customer("Gracias 🙏", 120),
    customer("Pami hijo", 120),
    customer("Necesito una d 2nda mano", 121),
    shopPhone("[audio enviado desde el celular]", 122),
  ]
  const decision = decideOwedReply(thread, NOW)
  assert.equal(decision.send, false)
  assert.equal(decision.send === false && decision.reason, "asesor_voice_note")
  assert.ok(decision.send === false && decision.alert?.includes("2nda mano"))
})

test("a burst of nothing but goodbyes is left alone", () => {
  const thread = [
    customer("Mil gracias ✨✨", 120),
    shopPhone("Con gusto, aquí estamos", 121),
  ]
  const decision = decideOwedReply(thread, NOW)
  assert.equal(decision.send === false && decision.reason, "just_a_closer")
})

test("a thread somebody already answered is not owed anything", () => {
  const thread = [
    shopPhone("Sí, la tenemos en talla 53", 60),
    customer("Tienen la talla 53?", 120),
    shopPhone("Hola, con gusto", 121),
  ]
  assert.equal(refusal(thread), "nobody_waiting")
})

test("the bot, not the shop, left it unanswered: counted apart, not answered", () => {
  const thread = [customer("Y en talla 56?", 120), botReply("La tenemos en 53", 121)]
  assert.equal(refusal(thread), "bot_wrote_last_before")
})

test("an answer to a campaign is not the shop abandoning a chat", () => {
  const thread = [
    customer("Me interesa, cuanto vale?", 120),
    {
      ...botReply("Promoción de diciembre", 121),
      channel_metadata: { campaign_id: "c1", marketing: true },
    },
  ]
  assert.equal(refusal(thread), "not_a_human_reply")
})

test("nobody ever answered this customer: a different bug, kept visible", () => {
  const thread = [customer("¡Hola! Quiero más información", 120)]
  assert.equal(refusal(thread), "no_previous_outbound")
})

test("the takeover pause has to be over first", () => {
  const thread = [
    customer("Y el precio?", MIN_AGE_MINUTES - 2),
    shopPhone("Hola, con gusto", MIN_AGE_MINUTES + 10),
  ]
  assert.equal(refusal(thread), "too_soon")
})

test("past the 24-hour window there is nothing to send", () => {
  const thread = [customer("Y el precio?", 30 * 60), shopPhone("Hola, con gusto", 31 * 60)]
  assert.equal(refusal(thread), "window_closed")
})

test("a person who acted after the customer wrote is handling it", () => {
  // The pause is newer than the message: the only trace left when an echo
  // reached us and its row was not saved.
  const thread = [
    { ...customer("Y el precio?", 120), contactPausedAt: ago(60) },
    shopPhone("Hola, con gusto", 121),
  ]
  assert.equal(refusal(thread), "person_acted_after")
})

test("a sticker with no text is not an answerable message", () => {
  const thread = [
    { ...customer("", 120), body: null, channel_message_id: "sticker-1" },
    shopPhone("Hola, con gusto", 121),
  ]
  assert.equal(refusal(thread), "nothing_to_answer")
})

test("the app's own greeting is neither the shop answering nor an answer owed", () => {
  const thread = [
    customer("Y el precio?", 120),
    {
      ...shopPhone("Gracias por escribir a Veloce, en un momento te atendemos", 121),
      channel_metadata: { provider: "telnyx", automated: true },
    },
    shopPhone("Claro que sí, con gusto", 122),
  ]
  assert.equal(decideOwedReply(thread, NOW).send, true, "the person's message is what counts")
})

// ---------------------------------------------------------------------------
// withinWritingHours
// ---------------------------------------------------------------------------

test("the job writes in the daytime in Colombia and not at night", () => {
  assert.equal(withinWritingHours(new Date("2026-12-16T18:00:00Z")), true, "1 PM")
  assert.equal(withinWritingHours(new Date("2026-12-16T12:00:00Z")), true, "7 AM")
  assert.equal(withinWritingHours(new Date("2026-12-16T11:00:00Z")), false, "6 AM")
  assert.equal(withinWritingHours(new Date("2026-12-17T01:00:00Z")), false, "8 PM")
  assert.equal(withinWritingHours(new Date("2026-12-17T08:00:00Z")), false, "3 AM")
})

// ---------------------------------------------------------------------------
// runOwedReplies
// ---------------------------------------------------------------------------

function world(options: { thread?: ThreadRow[]; contact?: Record<string, unknown> } = {}) {
  const thread = options.thread ?? [
    customer("Juan Perez, mi correo es correo@ejemplo.com", 180),
    customer("Necesito saber si me la pueden financiar", 181),
    shopPhone("Me regalas tus datos y te cuento", 182),
  ]
  return new FakeSupabase({
    crm_contacts: [
      {
        id: CONTACT,
        first_name: "Juan",
        last_name: "Perez",
        whatsapp_phone: PHONE,
        status: "active",
        ai_enabled: true,
        ai_paused_at: null,
        ...options.contact,
      },
    ],
    crm_interactions: thread.map((row, i) => ({
      id: `row-${i}`,
      ...row,
      type: "whatsapp_message",
    })),
    crm_app_settings: [],
  })
}

function deps(db?: FakeSupabase, overrides: Partial<OwedRepliesDeps> = {}) {
  const calls: { text: string; photo: string | null; answering: string }[] = []
  const alerts: string[] = []
  const live: OwedRepliesDeps = {
    write: async () => "Disculpa la demora! La talla 53 la tenemos disponible.",
    // Saves the reply the way the real sendBotReply does, so a second run
    // sees the thread as it would really be.
    send: (async (_supabase: unknown, reply: Parameters<typeof sendBotReply>[1]) => {
      calls.push({
        text: reply.text,
        photo: reply.photo?.name ?? null,
        answering: reply.answering,
      })
      db?.table("crm_interactions").push({
        id: `sent-${calls.length}`,
        contact_id: reply.contactId,
        type: "whatsapp_message",
        direction: "outbound",
        body: reply.text,
        occurred_at: new Date().toISOString(),
        channel_metadata: { ai_generated: true, answering: reply.answering },
      })
      return { ok: true }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any,
    photo: (async () => null) as OwedRepliesDeps["photo"],
    advisorAlert: (async (params: { reason: string }) => {
      alerts.push(params.reason)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any,
    isOperator: async () => false,
    ...overrides,
  }
  return { live, calls, alerts }
}

test("it answers the customer the shop left waiting, on the right number", async () => {
  const db = world()
  const { live, calls } = deps(db)
  const result = await runOwedReplies(db.client, NOW, live)

  assert.equal(result.sent, 1)
  assert.equal(calls.length, 1)
  assert.match(calls[0].text, /demora/)
  // It answers their NEWEST message, so an undelivered reply can be resent.
  assert.equal(calls[0].answering, thread0(db))
})

/** The newest inbound message id in the fake database. */
function thread0(db: FakeSupabase): string {
  const inbound = db
    .table("crm_interactions")
    .filter((r) => r.direction === "inbound")
    .sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at))
  return inbound[0].channel_message_id
}

test("the same message is never answered twice", async () => {
  const db = world()
  const { live, calls } = deps(db)
  assert.equal((await runOwedReplies(db.client, NOW, live)).sent, 1)

  const second = await runOwedReplies(db.client, NOW, live)
  assert.equal(second.sent, 0)
  assert.equal(second.skipped.nobody_waiting, 1, "the bot's own reply is now the newest")
  assert.equal(calls.length, 1)

  // And even with the reply gone (a save that failed), the claim still holds.
  const replies = db.table("crm_interactions")
  replies.splice(
    replies.findIndex((r) => r.direction === "outbound" && r.channel_metadata?.ai_generated),
    1
  )
  const third = await runOwedReplies(db.client, NOW, live)
  assert.equal(third.sent, 0)
  assert.equal(third.skipped.already_claimed, 1)
  assert.equal(calls.length, 1)
})

test("claiming a message marks that message and no other", async () => {
  const db = world()
  const { live } = deps(db)
  await runOwedReplies(db.client, NOW, live)

  const stamped = db
    .table("crm_interactions")
    .filter((r) => r.channel_metadata?.owed_reply)
    .map((r) => r.channel_message_id)
  assert.deepEqual(stamped, [thread0(db)])
})

test("a failed AI call is not claimed, so the customer is tried again", async () => {
  const db = world()
  const failing = deps(db, { write: async () => null })
  const first = await runOwedReplies(db.client, NOW, failing.live)
  assert.equal(first.skipped.ai_failed, 1)
  assert.equal(first.sent, 0)

  const working = deps(db)
  assert.equal((await runOwedReplies(db.client, NOW, working.live)).sent, 1)
})

test("the bot never books an appointment from a cron: it calls a person", async () => {
  const db = world()
  const { live, calls, alerts } = deps(db, {
    write: async () => "Claro! [CITA: bikefit | 2026-12-18 10:00 | Juan]",
  })
  const result = await runOwedReplies(db.client, NOW, live)

  assert.equal(result.sent, 0)
  assert.equal(result.skipped.wants_appointment, 1)
  assert.equal(calls.length, 0, "nothing goes to the customer")
  assert.equal(alerts.length, 1)
  assert.match(alerts[0], /agendar/)
})

test("[ASESOR: ...] is stripped, the answer goes out and a person is pinged", async () => {
  const db = world()
  const { live, calls, alerts } = deps(db, {
    write: async () =>
      "Disculpa la demora! Ya le paso tus datos a un asesor. [ASESOR: pidió financiación]",
  })
  const result = await runOwedReplies(db.client, NOW, live)

  assert.equal(result.sent, 1)
  assert.equal(calls.length, 1)
  assert.ok(!calls[0].text.includes("ASESOR"), "the marker never reaches the customer")
  assert.deepEqual(alerts, ["pidió financiación"])
})

test("[FOTO: ...] sends the photo, like any other reply", async () => {
  const db = world()
  const { live, calls } = deps(db, {
    write: async () => "Disculpa la demora! Mira la Oiz. [FOTO: Oiz H30]",
    photo: (async () => ({
      name: "Oiz H30",
      imageUrl: "https://example.com/oiz.jpg",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    })) as any,
  })
  assert.equal((await runOwedReplies(db.client, NOW, live)).sent, 1)
  assert.equal(calls[0].photo, "Oiz H30")
  assert.ok(!calls[0].text.includes("FOTO"))
})

test("the model can refuse: NO_SEGUIR sends nothing", async () => {
  const db = world()
  const { live, calls } = deps(db, { write: async () => "NO_SEGUIR" })
  const result = await runOwedReplies(db.client, NOW, live)
  assert.equal(result.skipped.nothing_to_add, 1)
  assert.equal(calls.length, 0)
})

test("someone answering while the bot was writing stops the send", async () => {
  const db = world()
  const { live, calls } = deps(db, {
    write: async () => {
      // A person answers from the inbox during the AI call.
      db.table("crm_interactions").push({
        contact_id: CONTACT,
        type: "whatsapp_message",
        direction: "outbound",
        body: "Hola Juan, ya te cuento",
        team_member_id: "member-1",
        occurred_at: ago(1),
        channel_metadata: { human_reply: true },
      })
      db.table("crm_contacts")[0].ai_enabled = false
      db.table("crm_contacts")[0].ai_paused_at = reallyAgo(1)
      return "Disculpa la demora!"
    },
  })
  const result = await runOwedReplies(db.client, NOW, live)
  assert.equal(result.sent, 0)
  assert.equal(calls.length, 0)
  assert.equal(result.skipped.contact_takeover, 1)
})

test("a customer marked 'no contactar' is left alone", async () => {
  const db = world({ contact: { status: "do_not_contact" } })
  const { live, calls } = deps(db)
  const result = await runOwedReplies(db.client, NOW, live)
  assert.equal(result.skipped.do_not_contact, 1)
  assert.equal(calls.length, 0)
})

test("the bot switched off by hand stays off", async () => {
  const db = world({ contact: { ai_enabled: false, ai_paused_at: null } })
  const { live, calls } = deps(db)
  const result = await runOwedReplies(db.client, NOW, live)
  assert.equal(result.skipped.contact_takeover, 1)
  assert.equal(calls.length, 0)
})

test("an operator's own number is never written to", async () => {
  const db = world()
  const { live, calls } = deps(db, { isOperator: async () => true })
  const result = await runOwedReplies(db.client, NOW, live)
  assert.equal(result.skipped.operator, 1)
  assert.equal(calls.length, 0)
})

test("the off switch stops the whole job", async () => {
  const db = world()
  db.table("crm_app_settings").push({ key: "owed_replies_enabled", value: false })
  const { live, calls } = deps(db)
  const result = await runOwedReplies(db.client, NOW, live)
  assert.equal(result.enabled, false)
  assert.equal(calls.length, 0)
})

test("at night it writes to nobody", async () => {
  const db = world()
  const { live, calls } = deps(db)
  const result = await runOwedReplies(db.client, new Date("2026-12-17T08:00:00Z"), live)
  assert.equal(result.skipped.outside_hours, 1)
  assert.equal(calls.length, 0)
})

test("the voice-note refusal pings a person once, not on every run", async () => {
  const db = world({
    thread: [
      customer("Gracias 🙏", 120),
      customer("Pami hijo", 120),
      customer("Necesito una d 2nda mano", 121),
      shopPhone("[audio enviado desde el celular]", 122),
    ],
  })
  const { live, calls, alerts } = deps(db)
  const first = await runOwedReplies(db.client, NOW, live)
  assert.equal(first.skipped.asesor_voice_note, 1)
  assert.equal(first.alerted, 1)
  assert.equal(calls.length, 0, "nothing goes to the customer")
  assert.match(alerts[0], /2nda mano/)

  const second = await runOwedReplies(db.client, NOW, live)
  assert.equal(second.skipped.asesor_voice_note, 1)
  assert.equal(second.alerted, 0, "already claimed")
  assert.equal(alerts.length, 1)
})

test("a customer saved twice gets one answer, not two", async () => {
  const db = world()
  // The same phone written the other way, as a duplicate used to be saved.
  db.table("crm_contacts").push({
    id: "contact-copy",
    first_name: "Juan",
    whatsapp_phone: PHONE.replace("+", ""),
    status: "active",
    ai_enabled: true,
    ai_paused_at: null,
  })
  db.table("crm_interactions").push({
    contact_id: "contact-copy",
    type: "whatsapp_message",
    direction: "inbound",
    body: "Siguen ahi?",
    occurred_at: ago(179),
    channel_message_id: "in-copy",
    channel_metadata: { provider: "telnyx" },
  })
  const { live, calls } = deps(db)
  const result = await runOwedReplies(db.client, NOW, live)
  assert.equal(result.considered, 1, "one customer, not two contacts")
  assert.equal(result.sent, 1)
  assert.equal(calls.length, 1)
})

test("Instagram and Messenger are counted, never written to", async () => {
  const db = world({ thread: [] })
  db.table("crm_interactions").push({
    contact_id: CONTACT,
    type: "instagram_message",
    direction: "inbound",
    body: "Hola, precio?",
    occurred_at: ago(120),
    channel_message_id: "ig-1",
  })
  const { live, calls } = deps(db)
  const result = await runOwedReplies(db.client, NOW, live)
  assert.equal(result.skipped.channel_not_supported, 1)
  assert.equal(calls.length, 0)
})
