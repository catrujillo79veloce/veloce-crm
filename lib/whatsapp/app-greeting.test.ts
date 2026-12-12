// ---------------------------------------------------------------------------
// Tests for letting the bot see the WhatsApp Business app's greeting before
// it answers a new customer.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import type { HistoryRow } from "@/lib/ai/build-ai-input"
import {
  GREETING_WAITS_MS,
  awaitingAppGreeting,
  historyWithAppGreeting,
} from "@/lib/whatsapp/app-greeting"
import {
  CONTACT,
  CUSTOMER_MESSAGE_ID,
  GREETING,
  at,
  customerMessage,
  runningConversation,
  world,
} from "@/lib/test-support/whatsapp-world"
import type { FakeSupabase, Row } from "@/lib/test-support/fake-supabase"

const current = { messageId: CUSTOMER_MESSAGE_ID, occurredAt: at(0) }

/** The app's greeting to this customer, saved as process-echo saves it. */
const appGreeting = (seconds = 3): Row => ({
  contact_id: CONTACT,
  type: "whatsapp_message",
  direction: "outbound",
  body: GREETING,
  channel_message_id: "echo:wamid.greeting",
  channel_metadata: { automated: true, via: "whatsapp_business_app" },
  occurred_at: at(seconds),
})

/** The app greeted some other customer yesterday: automatic messages are on. */
const greetedSomeoneElse = (): Row => ({
  ...appGreeting(-20 * 3600),
  contact_id: "contact-earlier",
  channel_message_id: "echo:wamid.other",
})

const newestFirst = (rows: Row[]) =>
  [...rows].sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at))

function readHistory(db: FakeSupabase) {
  return async (): Promise<HistoryRow[]> =>
    newestFirst(db.table("crm_interactions").filter((r) => r.contact_id === CONTACT)) as HistoryRow[]
}

test("only the customer's first message so far: the greeting is still to come", () => {
  assert.equal(awaitingAppGreeting([customerMessage() as HistoryRow], current), true)
  // A quick burst of first messages is still the start.
  assert.equal(
    awaitingAppGreeting(
      newestFirst([customerMessage(-15, "wamid.0"), customerMessage()]) as HistoryRow[],
      current
    ),
    true
  )
})

test("once anything was answered, or the chat is older, nothing is awaited", () => {
  assert.equal(
    awaitingAppGreeting(newestFirst([customerMessage(), appGreeting()]) as HistoryRow[], current),
    false
  )
  assert.equal(
    awaitingAppGreeting(newestFirst(runningConversation()) as HistoryRow[], current),
    false
  )
  assert.equal(
    awaitingAppGreeting(
      newestFirst([customerMessage(-120, "wamid.0"), customerMessage()]) as HistoryRow[],
      current
    ),
    false
  )
})

test("the bot waits for the greeting and then answers with it in view", async () => {
  const db = world({ interactions: [greetedSomeoneElse(), customerMessage()] })
  let waits = 0
  const rows = await historyWithAppGreeting(db.client, {
    rows: await readHistory(db)(),
    current,
    readHistory: readHistory(db),
    sleep: async () => {
      waits += 1
      if (waits === 2) db.table("crm_interactions").push(appGreeting())
    },
    now: new Date(at(5)),
  })
  assert.equal(waits, 2, "stops looking as soon as the greeting is in")
  assert.ok(rows.some((r) => r.body === GREETING))
})

test("no greeting arrives: the bot answers after a few seconds anyway", async () => {
  const db = world({ interactions: [greetedSomeoneElse(), customerMessage()] })
  let waits = 0
  const rows = await historyWithAppGreeting(db.client, {
    rows: await readHistory(db)(),
    current,
    readHistory: readHistory(db),
    sleep: async () => {
      waits += 1
    },
    now: new Date(at(5)),
  })
  assert.equal(waits, GREETING_WAITS_MS.length)
  assert.equal(rows.length, 1)
})

test("the app sends no automatic messages lately: no waiting", async () => {
  const db = world({ interactions: [customerMessage()] })
  let waits = 0
  await historyWithAppGreeting(db.client, {
    rows: await readHistory(db)(),
    current,
    readHistory: readHistory(db),
    sleep: async () => {
      waits += 1
    },
    now: new Date(at(5)),
  })
  assert.equal(waits, 0)
})

test("a running conversation never waits", async () => {
  const db = world({ interactions: [greetedSomeoneElse(), ...runningConversation()] })
  let waits = 0
  await historyWithAppGreeting(db.client, {
    rows: await readHistory(db)(),
    current,
    readHistory: readHistory(db),
    sleep: async () => {
      waits += 1
    },
    now: new Date(at(5)),
  })
  assert.equal(waits, 0)
})
