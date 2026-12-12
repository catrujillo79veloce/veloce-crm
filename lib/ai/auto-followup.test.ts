// ---------------------------------------------------------------------------
// Tests for when a quiet conversation gets a follow-up.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { decideFollowup } from "@/lib/ai/auto-followup"

const NOW = new Date("2026-12-07T14:00:00Z")
const hoursAgo = (h: number) =>
  new Date(NOW.getTime() - h * 3_600_000).toISOString()

const bot = (h: number, extra: Record<string, unknown> = {}) => ({
  direction: "outbound",
  body: "La Oiz H30 esta en $10.499.000",
  occurred_at: hoursAgo(h),
  channel_metadata: { ai_generated: true, ...extra },
})
const customer = (h: number) => ({
  direction: "inbound",
  body: "info",
  occurred_at: hoursAgo(h),
})

test("bot answered, customer silent since yesterday afternoon: follow up", () => {
  assert.deepEqual(decideFollowup([bot(17), customer(17.1)], NOW), { send: true })
})

test("never when the customer wrote last", () => {
  assert.deepEqual(decideFollowup([customer(10), bot(11)], NOW), {
    send: false,
    reason: "customer_wrote_last",
  })
})

test("not too early, and not once the 24 h window is closing", () => {
  assert.deepEqual(decideFollowup([bot(3), customer(3)], NOW), {
    send: false,
    reason: "too_soon",
  })
  assert.deepEqual(decideFollowup([bot(23.5), customer(23.6)], NOW), {
    send: false,
    reason: "window_closed",
  })
})

test("only one follow-up per silence", () => {
  assert.deepEqual(
    decideFollowup([bot(9, { followup: true }), bot(20), customer(20)], NOW),
    { send: false, reason: "already_followed_up" }
  )
})

test("a person on the team wrote last: leave it to them", () => {
  const fromAlertReply = {
    direction: "outbound",
    body: "Si hay talla 53",
    occurred_at: hoursAgo(12),
    channel_metadata: { human_reply: true },
  }
  assert.deepEqual(decideFollowup([fromAlertReply, customer(13)], NOW), {
    send: false,
    reason: "human_wrote_last",
  })
  const fromInbox = { ...bot(12), team_member_id: "u1" }
  assert.deepEqual(decideFollowup([fromInbox, customer(13)], NOW), {
    send: false,
    reason: "human_wrote_last",
  })
})

test("the app's automatic message is not a person writing last", () => {
  // The greeting / away message sent by the WhatsApp Business app itself.
  const automatic = (h: number) => ({
    direction: "outbound",
    body: "Gracias por tu mensaje. En este momento no podemos responder.",
    occurred_at: hoursAgo(h),
    channel_metadata: { automated: true, via: "whatsapp_business_app" },
  })
  // On top of the bot's answer: the follow-up still goes.
  assert.deepEqual(decideFollowup([automatic(16.9), bot(17), customer(17.1)], NOW), {
    send: true,
  })
  // Right after the customer's message: the customer wrote last.
  assert.deepEqual(decideFollowup([automatic(12), customer(12.001)], NOW), {
    send: false,
    reason: "customer_wrote_last",
  })
})

test("a person typing on the shop phone still counts as a person", () => {
  const typed = {
    direction: "outbound",
    body: "Hola! sí hay en talla M",
    occurred_at: hoursAgo(12),
    channel_metadata: { human_reply: true, via: "whatsapp_business_app" },
  }
  assert.deepEqual(decideFollowup([typed, bot(12.1), customer(12.2)], NOW), {
    send: false,
    reason: "human_wrote_last",
  })
})

test("an empty thread is skipped", () => {
  assert.deepEqual(decideFollowup([], NOW), { send: false, reason: "empty_thread" })
})
