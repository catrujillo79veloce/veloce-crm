// ---------------------------------------------------------------------------
// Tests for telling the WhatsApp Business app's automatic messages apart from
// what a person types on the shop phone. Cases mirror what was seen in
// production on 11–12 Dec 2026 (texts made up).
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { isAutomaticEcho } from "@/lib/whatsapp/echo-kind"
import { AWAY, GREETING } from "@/lib/test-support/whatsapp-world"

test("the greeting a few seconds after the customer wrote is automatic", () => {
  assert.equal(
    isAutomaticEcho({ text: GREETING, secondsAfterCustomer: 3, sameTextOtherCustomers: 14 }),
    true
  )
  assert.equal(
    isAutomaticEcho({ text: AWAY, secondsAfterCustomer: 6, sameTextOtherCustomers: 6 }),
    true
  )
})

test("the same long text sent later is a person (it can be pasted)", () => {
  assert.equal(
    isAutomaticEcho({ text: GREETING, secondsAfterCustomer: 22, sameTextOtherCustomers: 14 }),
    false
  )
})

test("a short text people repeat is a person, however fast", () => {
  // "Hola buenos días" went to 6 customers, typed by hand.
  assert.equal(
    isAutomaticEcho({ text: "Hola buenos días", secondsAfterCustomer: 5, sameTextOtherCustomers: 6 }),
    false
  )
  // A pasted price (49 characters, the longest repeated text people sent).
  assert.equal(
    isAutomaticEcho({
      text: "10,449,000\nPor este mes tiene el 10% de descuento",
      secondsAfterCustomer: 5,
      sameTextOtherCustomers: 2,
    }),
    false
  )
})

test("a long text nobody else received is a person", () => {
  // Also how a NEW greeting starts out: its first two customers still pause
  // the bot, as before, until the text is recognised.
  assert.equal(
    isAutomaticEcho({ text: GREETING, secondsAfterCustomer: 3, sameTextOtherCustomers: 1 }),
    false
  )
})

test("without a recent message from the customer it is a person", () => {
  assert.equal(
    isAutomaticEcho({ text: GREETING, secondsAfterCustomer: null, sameTextOtherCustomers: 14 }),
    false
  )
  assert.equal(
    isAutomaticEcho({ text: GREETING, secondsAfterCustomer: -2, sameTextOtherCustomers: 14 }),
    false
  )
})

test("a photo, audio or file sent from the phone is a person", () => {
  assert.equal(
    isAutomaticEcho({
      text: "[image enviado desde el celular]",
      secondsAfterCustomer: 3,
      sameTextOtherCustomers: 12,
    }),
    false
  )
})
