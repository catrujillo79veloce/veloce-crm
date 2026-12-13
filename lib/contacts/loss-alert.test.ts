// ---------------------------------------------------------------------------
// Tests for the alert about a customer message the CRM could not save, and
// for how those alerts are held back. Numbers, ids and texts are made up.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { lostMessageAlert, lostMessageSnippet, LOST_MESSAGE_KIND } from "@/lib/contacts/loss-alert"
import { claimFailureAlert } from "@/lib/ai/notify-admin"

const DUPLICATE = {
  code: "23505",
  message: 'duplicate key value violates unique constraint "crm_contacts_whatsapp_key_unique"',
}

test("WhatsApp on the shop's number: who, what, and that the chat is on the phone", () => {
  const { kind, detail, subject } = lostMessageAlert({
    channel: "whatsapp",
    stage: "contact",
    customerId: "+573000000101",
    customerName: "Ana Ruiz",
    text: "Hola, ¿tienen la bici del anuncio?",
    provider: "telnyx",
    error: DUPLICATE,
  })
  assert.equal(kind, LOST_MESSAGE_KIND)
  assert.match(detail, /Ana Ruiz \(\+573000000101\)/)
  assert.match(detail, /«Hola, ¿tienen la bici del anuncio\?»/)
  assert.match(detail, /celular/)
  assert.doesNotMatch(detail, /número viejo/)
  // Spanish, not Postgres.
  assert.doesNotMatch(detail, /duplicate|23505|violates/)
  assert.equal(subject, "whatsapp:+573000000101")
})

test("WhatsApp on the old number: the alert says it is not on the shop's phone", () => {
  const { detail } = lostMessageAlert({
    channel: "whatsapp",
    stage: "message",
    customerId: "+573000000101",
    text: "Info",
    error: { message: "insert returned no row" },
  })
  assert.match(detail, /número viejo/)
  assert.match(detail, /única copia/)
  assert.doesNotMatch(detail, /insert returned/)
})

test("a hidden-number customer is named as in the inbox, not by the raw id", () => {
  const { detail, subject } = lostMessageAlert({
    channel: "whatsapp",
    stage: "contact",
    customerId: "CO.3312345678904523",
    text: "Hola",
    provider: "telnyx",
    error: DUPLICATE,
  })
  assert.match(detail, /Cliente oculto …4523/)
  assert.equal(subject, "whatsapp:CO.3312345678904523")
})

test("Instagram and Messenger: the sender's id tail and the message, to find the chat", () => {
  const ig = lostMessageAlert({
    channel: "instagram",
    stage: "contact",
    customerId: "17840000000000101",
    text: "Precio del casco?",
    error: DUPLICATE,
  })
  assert.match(ig.detail, /Instagram \(id …0101\)/)
  assert.match(ig.detail, /«Precio del casco\?»/)
  assert.doesNotMatch(ig.detail, /17840000000000101/)

  const fb = lostMessageAlert({
    channel: "messenger",
    stage: "message",
    customerId: "26000000000000202",
    mediaKind: "audio",
    error: { code: "23503", message: "violates foreign key constraint" },
  })
  assert.match(fb.detail, /Messenger \(id …0202\)/)
  assert.match(fb.detail, /envió una nota de voz/)
  assert.match(fb.detail, /fusionó o se borró/)
  assert.notEqual(ig.subject, fb.subject)
})

test("the snippet is short, on one line, and says what came when there is no text", () => {
  assert.equal(lostMessageSnippet("  Hola\n\n  qué tal  "), "«Hola qué tal»")
  assert.equal(lostMessageSnippet("", "image"), "(envió una foto)")
  assert.equal(lostMessageSnippet(null, "weird"), "(envió un adjunto)")
  assert.equal(lostMessageSnippet(null), "(sin texto)")
  assert.equal(lostMessageSnippet("Mira", "video"), "«Mira» y un video")
  const long = lostMessageSnippet("x".repeat(500))
  assert.ok(long.length <= 122, String(long.length))
  assert.ok(long.endsWith("…»"))
})

// --- How the alerts are held back -------------------------------------------

test("without a subject: one alert per kind every ten minutes, as before", () => {
  const t0 = Date.parse("2026-12-13T15:00:00Z")
  assert.equal(claimFailureAlert("test-kind-a", undefined, t0), true)
  assert.equal(claimFailureAlert("test-kind-a", undefined, t0 + 60_000), false)
  assert.equal(claimFailureAlert("test-kind-a", undefined, t0 + 10 * 60_000), true)
})

test("one customer failing over and over does not hide another customer's loss", () => {
  const t0 = Date.parse("2026-12-13T15:00:00Z")
  assert.equal(claimFailureAlert("test-kind-b", "whatsapp:+57300A", t0), true)
  // The same customer again: held back.
  assert.equal(claimFailureAlert("test-kind-b", "whatsapp:+57300A", t0 + 1_000), false)
  // Another customer, same kind, same minute: alerted.
  assert.equal(claimFailureAlert("test-kind-b", "whatsapp:+57300B", t0 + 2_000), true)
})

test("an outage that hits everyone stops at a few alerts per ten minutes", () => {
  const t0 = Date.parse("2026-12-13T15:00:00Z")
  const sent = Array.from({ length: 20 }, (_, i) =>
    claimFailureAlert("test-kind-c", `instagram:${i}`, t0 + i * 1_000)
  ).filter(Boolean).length
  assert.equal(sent, 5)
  // Ten minutes after the first one, room again.
  assert.equal(claimFailureAlert("test-kind-c", "instagram:new", t0 + 10 * 60_000 + 1), true)
})
