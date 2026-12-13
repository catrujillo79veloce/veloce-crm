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
} from "@/lib/contacts/identity"

// --- whatsappKey -------------------------------------------------------------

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

test("an error reads as code and message in logs and alerts", () => {
  assert.equal(
    describeDbError(unique),
    '23505: duplicate key value violates unique constraint "crm_contacts_whatsapp_key_unique"'
  )
  assert.equal(describeDbError({ message: "fetch failed" }), "sin código: fetch failed")
  assert.equal(describeDbError(null), "sin detalle")
})
