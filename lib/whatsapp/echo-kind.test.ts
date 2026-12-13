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

const opening = { conversationOpening: true }

test("the greeting a few seconds after a new customer wrote is automatic", () => {
  assert.equal(isAutomaticEcho({ ...opening, text: GREETING, secondsAfterCustomer: 3 }), true)
  assert.equal(isAutomaticEcho({ ...opening, text: AWAY, secondsAfterCustomer: 6 }), true)
})

test("a brand-new greeting is automatic from its very first customer", () => {
  // Each ad has its own welcome text. Requiring it to have gone to other
  // customers first left its first two without the bot (and before this rule
  // about 4 in 5 new customers waited for a person).
  assert.equal(isAutomaticEcho({ ...opening, text: GREETING, secondsAfterCustomer: 2 }), true)
})

test("a long text pasted 5 s after the customer wrote, mid-conversation, is a person", () => {
  assert.equal(
    isAutomaticEcho({ conversationOpening: false, text: GREETING, secondsAfterCustomer: 5 }),
    false
  )
})

test("the same long text sent later is a person (it can be pasted)", () => {
  assert.equal(isAutomaticEcho({ ...opening, text: GREETING, secondsAfterCustomer: 22 }), false)
})

test("8 s after the customer's first message is the limit; 9 s is a person", () => {
  // Automatic ones leave 2–6 s after it; the fastest person ever took 8 s.
  assert.equal(isAutomaticEcho({ ...opening, text: GREETING, secondsAfterCustomer: 8 }), true)
  assert.equal(isAutomaticEcho({ ...opening, text: GREETING, secondsAfterCustomer: 9 }), false)
})

test("a short text is a person, however fast", () => {
  // "Hola buenos días", typed by hand to many customers.
  assert.equal(
    isAutomaticEcho({ ...opening, text: "Hola buenos días", secondsAfterCustomer: 5 }),
    false
  )
  // A pasted price (49 characters, the longest repeated text people sent).
  assert.equal(
    isAutomaticEcho({
      ...opening,
      text: "10,449,000\nPor este mes tiene el 10% de descuento",
      secondsAfterCustomer: 5,
    }),
    false
  )
})

test("without a recent message from the customer it is a person", () => {
  assert.equal(isAutomaticEcho({ ...opening, text: GREETING, secondsAfterCustomer: null }), false)
  assert.equal(isAutomaticEcho({ ...opening, text: GREETING, secondsAfterCustomer: -2 }), false)
})

test("a photo, audio or file sent from the phone is a person", () => {
  assert.equal(
    isAutomaticEcho({
      ...opening,
      text: "[image enviado desde el celular]",
      secondsAfterCustomer: 3,
    }),
    false
  )
})
