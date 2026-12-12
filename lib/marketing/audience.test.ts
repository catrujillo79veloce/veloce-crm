// ---------------------------------------------------------------------------
// Tests for who gets a campaign, and from which WhatsApp number.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { campaignSendDecision } from "@/lib/marketing/audience"

const on305Open = { provider: "telnyx", windowOpen: true } as const
const on305Closed = { provider: "telnyx", windowOpen: false } as const
const onOldOpen = { provider: "meta", windowOpen: true } as const
const onOldClosed = { provider: "meta", windowOpen: false } as const

test("free text goes out on the customer's own number while its window is open", () => {
  assert.deepEqual(campaignSendDecision("freeform", on305Open), {
    send: true,
    provider: "telnyx",
  })
  assert.deepEqual(campaignSendDecision("freeform", onOldOpen), {
    send: true,
    provider: "meta",
  })
})

test("free text is held back when the window is closed or unknown", () => {
  for (const route of [on305Closed, onOldClosed, undefined]) {
    assert.deepEqual(campaignSendDecision("freeform", route), {
      send: false,
      reason: "window_closed",
    })
  }
})

test("templates go out on the old number, never to customers of the 305", () => {
  assert.deepEqual(campaignSendDecision("template", onOldClosed), {
    send: true,
    provider: "meta",
  })
  // Never wrote on WhatsApp: the old number's template, as before.
  assert.deepEqual(campaignSendDecision("template", undefined), {
    send: true,
    provider: "meta",
  })
  for (const route of [on305Open, on305Closed]) {
    assert.deepEqual(campaignSendDecision("template", route), {
      send: false,
      reason: "shop_number",
    })
  }
})
