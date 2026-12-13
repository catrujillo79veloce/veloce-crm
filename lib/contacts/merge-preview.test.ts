// ---------------------------------------------------------------------------
// Tests for the merge dialog's warning about identifiers a merge drops.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { identifiersLostInMerge, lostIdentifiersWarning } from "@/lib/contacts/merge-preview"

// Made-up phones and ids.

test("a different WhatsApp of the removed contact is lost", () => {
  assert.deepEqual(
    identifiersLostInMerge({ whatsapp_phone: "+573001110060" }, { whatsapp_phone: "+573001110061" }),
    [{ channel: "WhatsApp", value: "+573001110061" }]
  )
})

test("the same WhatsApp in another form is not lost", () => {
  assert.deepEqual(
    identifiersLostInMerge({ whatsapp_phone: "+573001110060" }, { whatsapp_phone: "3001110060" }),
    []
  )
  assert.deepEqual(
    identifiersLostInMerge(
      { whatsapp_phone: "CO.1234567890123456" },
      { whatsapp_phone: "1234567890123456" }
    ),
    []
  )
})

test("an identifier only the removed contact has is kept (it fills the survivor's)", () => {
  assert.deepEqual(
    identifiersLostInMerge(
      { whatsapp_phone: null, instagram_id: "", facebook_id: null },
      { whatsapp_phone: "+573001110061", instagram_id: "ig-2", facebook_id: "fb-2" }
    ),
    []
  )
})

test("different Instagram and Facebook ids are lost too", () => {
  assert.deepEqual(
    identifiersLostInMerge(
      { instagram_id: "ig-1", facebook_id: "fb-1" },
      { instagram_id: "ig-2", facebook_id: "fb-1" }
    ),
    [{ channel: "Instagram", value: "ig-2" }]
  )
})

test("the warning names what is lost and what happens next, in Spanish", () => {
  assert.equal(lostIdentifiersWarning([], "Beto", "Ana"), null)
  const warning = lostIdentifiersWarning(
    [{ channel: "WhatsApp", value: "+573001110061" }],
    "Beto",
    "Ana"
  )
  assert.match(warning!, /^No se conserva el WhatsApp \+573001110061 de "Beto": "Ana" se queda con el suyo\./)
  assert.match(warning!, /contacto nuevo que no hereda "No contactar" ni la IA apagada/)
})
