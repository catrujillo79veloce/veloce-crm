// ---------------------------------------------------------------------------
// Tests for what makes two contacts the same customer (whatsappKey, the twin
// of the SQL crm_whatsapp_key) and for reading the database's refusals.
// Numbers and ids are made up.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  isForeignKeyViolation,
  isUniqueViolation,
  violatedConstraint,
  violatedContactIdentifier,
  whatsappKey,
  describeDbError,
  dbErrorSummary,
  isPlaceholderName,
} from "@/lib/contacts/identity"
import { WHATSAPP_KEY_CASES } from "@/lib/contacts/whatsapp-key-cases"

// --- whatsappKey -------------------------------------------------------------

test("whatsappKey gives the same key as crm_whatsapp_key for every shared case", () => {
  for (const [input, key] of WHATSAPP_KEY_CASES) assert.equal(whatsappKey(input), key, String(input))
})

test("two different hidden-number ids never share a key, and never take a phone's", () => {
  assert.notEqual(whatsappKey("CO.ENT.AB12"), whatsappKey("CO.XY12"))
  assert.notEqual(whatsappKey("CO.3000000008"), whatsappKey("+573000000008"))
})

test("one Colombian mobile, every way it is written, is one key", () => {
  for (const form of [
    "+573001112233",
    "573001112233",
    "3001112233",
    "+57 300 111 2233",
    "(300) 111-2233",
    " +57-300-111-2233 ",
  ]) {
    assert.equal(whatsappKey(form), "573001112233", form)
  }
})

test("a phone outside Colombia: with or without '+', one key, its digits", () => {
  assert.equal(whatsappKey("5215512345678"), "5215512345678")
  assert.equal(whatsappKey("+5215512345678"), "5215512345678")
  assert.equal(whatsappKey("+1 305 555 0100"), "13055550100")
})

test("a hidden-number id and the digits it was once stored as share a key", () => {
  assert.equal(whatsappKey("CO.3312345678904523"), "3312345678904523")
  assert.equal(whatsappKey("3312345678904523"), "3312345678904523")
  assert.equal(whatsappKey("US.ENT.11815799212886844830"), "11815799212886844830")
})

test("only 10 digits starting with 3 get the country code", () => {
  // A landline, or a mobile already with its code: digits as they are.
  assert.equal(whatsappKey("6041234567"), "6041234567")
  assert.equal(whatsappKey("30011122334"), "30011122334")
  assert.equal(whatsappKey("300111223"), "300111223")
  // A 16-digit id starting with 3 is not a mobile.
  assert.notEqual(whatsappKey("3312345678904523"), "573312345678904523")
})

test("an id never takes a phone's key", () => {
  // 16 digits or more vs at most 15 (with country code 57: 12).
  const id = whatsappKey("CO.3001112233000000")
  assert.notEqual(id, whatsappKey("+573001112233"))
  assert.ok((id ?? "").length >= 16)
})

test("nothing to key on → null (the row is not indexed)", () => {
  for (const empty of [null, undefined, "", "   ", "+", "CO.", "sin número", "--"]) {
    assert.equal(whatsappKey(empty), null, String(empty))
  }
})

test("only the digits 0-9 count", () => {
  // Arabic-Indic digits are not 0-9: dropped like any other character.
  assert.equal(whatsappKey("٣٠٠١١١٢٢٣٣"), null)
  assert.equal(whatsappKey("３００１１１２２３３"), null)
})

// --- Reading the database's errors ------------------------------------------

const unique = {
  code: "23505",
  message: 'duplicate key value violates unique constraint "crm_contacts_whatsapp_key_unique"',
  details: "Key (crm_whatsapp_key(whatsapp_phone))=(573001112233) already exists.",
  hint: null,
}
const foreignKey = {
  code: "23503",
  message:
    'insert or update on table "crm_interactions" violates foreign key constraint "crm_interactions_contact_id_fkey"',
  details: 'Key (contact_id)=(00000000-0000-0000-0000-000000000000) is not present in table "crm_contacts".',
}

test("23505 and 23503 are told apart; anything else is neither", () => {
  assert.equal(isUniqueViolation(unique), true)
  assert.equal(isForeignKeyViolation(unique), false)
  assert.equal(isForeignKeyViolation(foreignKey), true)
  assert.equal(isUniqueViolation(foreignKey), false)
  for (const other of [null, undefined, "23505", 23505, {}, { code: "PGRST116" }, { code: 23505 }]) {
    assert.equal(isUniqueViolation(other), false, String(other))
    assert.equal(isForeignKeyViolation(other), false, String(other))
  }
})

test("the constraint is read from the message, or else from the details", () => {
  assert.equal(violatedConstraint(unique), "crm_contacts_whatsapp_key_unique")
  assert.equal(violatedConstraint(foreignKey), "crm_interactions_contact_id_fkey")
  assert.equal(
    violatedConstraint({
      code: "23505",
      message: "duplicate key",
      details: 'violates unique constraint "crm_contacts_instagram_id_unique"',
    }),
    "crm_contacts_instagram_id_unique"
  )
  assert.equal(violatedConstraint({ code: "23505", message: "duplicate key" }), null)
  assert.equal(violatedConstraint(null), null)
})

test("which identifier of a contact collided", () => {
  assert.equal(violatedContactIdentifier(unique), "whatsapp_phone")
  const index = (name: string) => ({
    code: "23505",
    message: `duplicate key value violates unique constraint "${name}"`,
  })
  assert.equal(violatedContactIdentifier(index("crm_contacts_instagram_id_unique")), "instagram_id")
  assert.equal(violatedContactIdentifier(index("crm_contacts_facebook_id_unique")), "facebook_id")
  // Another table's index, or not a unique violation at all.
  assert.equal(violatedContactIdentifier(index("idx_crm_interactions_channel_msg")), null)
  assert.equal(violatedContactIdentifier(foreignKey), null)
})

test("an error reads as code and message in logs", () => {
  assert.equal(
    describeDbError(unique),
    '23505: duplicate key value violates unique constraint "crm_contacts_whatsapp_key_unique"'
  )
  assert.equal(describeDbError({ message: "fetch failed" }), "sin código: fetch failed")
  assert.equal(describeDbError(null), "sin detalle")
})

test("alerts say what went wrong in Spanish, never Postgres' own text", () => {
  assert.match(dbErrorSummary(unique), /contacto que ya existe/)
  assert.match(dbErrorSummary(foreignKey), /fusionó o se borró/)
  assert.match(dbErrorSummary({ message: "insert returned no row" }), /no respondió o no confirmó/)
  assert.match(dbErrorSummary({ code: "PGRST301", message: "JWT expired" }), /no respondió/)
  assert.match(dbErrorSummary({ code: "22P02", message: "invalid input syntax" }), /rechazó/)
  assert.match(dbErrorSummary(null), /no respondió/)
  for (const err of [unique, foreignKey, { message: "insert returned no row" }]) {
    assert.doesNotMatch(dbErrorSummary(err), /duplicate|violates|insert|\d{5}/)
  }
})

// --- isPlaceholderName (twin of crm_is_placeholder_name) -----------------------

test("names the system makes up are placeholders", () => {
  for (const [first, last] of [
    ["Instagram", "User 000101"],
    ["Facebook", "User 000101"],
    ["Cliente", "oculto …4523"],
    ["Usuario", "…1234"],
    ["+573000000101", ""],
    ["3000000101", null],
    ["", "Ruiz"],
    [null, null],
    ["Facebook", ""],
    ["facebook", null],
    ["  Instagram ", "  "],
  ] as const) {
    assert.equal(isPlaceholderName(first, last), true, `${first} ${last}`)
  }
})

test("a real name is not a placeholder", () => {
  for (const [first, last] of [
    ["Ana", "Ruiz"],
    ["Ana", ""],
    // What Lead Ads used to invent. The SQL twin does not count it, so Lead
    // Ads no longer makes it up (it leaves "Facebook" alone).
    ["Facebook", "Lead"],
    ["Instagramer", ""],
    ["Usuarios", "Felices"],
    ["12345", ""], // under 6 digits
  ] as const) {
    assert.equal(isPlaceholderName(first, last), false, `${first} ${last}`)
  }
})
