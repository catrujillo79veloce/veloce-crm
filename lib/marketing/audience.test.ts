// ---------------------------------------------------------------------------
// Tests for who gets a campaign, and from which WhatsApp number.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { campaignSendDecision, countPhones, planCampaign } from "@/lib/marketing/audience"
import { FakeSupabase } from "@/lib/test-support/fake-supabase"
import { openWindowRoutes, type WhatsAppRoute } from "@/lib/whatsapp/customer-route"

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

test("a customer saved as two contacts gets the campaign once (free text)", async () => {
  // Made-up phone, stored two ways by two simultaneous first messages.
  const contacts = [
    { id: "copy-a", first_name: "Ana", whatsapp_phone: "+573001110010" },
    { id: "copy-b", first_name: "Ana", whatsapp_phone: "573001110010" },
    { id: "other", first_name: "Luis", whatsapp_phone: "+573001110011" },
  ]
  const now = new Date("2026-12-12T14:00:00Z")
  const db = new FakeSupabase({
    crm_contacts: contacts,
    crm_interactions: [
      {
        contact_id: "copy-b",
        type: "whatsapp_message",
        direction: "inbound",
        occurred_at: "2026-12-12T12:00:00Z",
        channel_metadata: { provider: "telnyx" },
      },
    ],
  })
  // Both copies get the open window of the phone…
  const routes = await openWindowRoutes(db.client, contacts, now)
  assert.equal(routes.size, 2)

  // …but the phone gets one message.
  const plan = planCampaign("freeform", contacts, routes)
  assert.deepEqual(
    plan.send.map((s) => [s.contact.id, s.provider]),
    [["copy-a", "telnyx"]]
  )
  assert.equal(plan.duplicates, 1)
  assert.equal(plan.windowClosed, 1) // "other" never wrote
  assert.equal(countPhones(contacts), 2)
})

test("templates: one per phone, customers of the 305 counted once", () => {
  const contacts = [
    { id: "a", first_name: "", whatsapp_phone: "+573001110012" },
    { id: "a2", first_name: "", whatsapp_phone: "3001110012" },
    { id: "b", first_name: "", whatsapp_phone: "+573001110013" },
    { id: "b2", first_name: "", whatsapp_phone: "573001110013" },
  ]
  const routes = new Map<string, WhatsAppRoute>([
    ["a", onOldClosed],
    ["a2", onOldClosed],
    ["b", on305Open],
    ["b2", on305Open],
  ])
  const plan = planCampaign("template", contacts, routes)
  assert.deepEqual(plan.send.map((s) => s.contact.id), ["a"])
  assert.equal(plan.shopNumber, 1)
  assert.equal(plan.duplicates, 2)
})
