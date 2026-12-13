// ---------------------------------------------------------------------------
// Tests for the merge dialog's preview: two contacts with different
// identifiers can't be merged (the database refuses), and it says why.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { identifiersLostInMerge, mergeBlockedMessage } from "@/lib/contacts/merge-preview"

// Made-up phones and ids.

test("a different WhatsApp of the removed contact is found", () => {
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

test("nothing different: the merge is not blocked", () => {
  assert.equal(mergeBlockedMessage([]), null)
})

test("a different WhatsApp blocks the merge and says how to get out of it", () => {
  assert.equal(
    mergeBlockedMessage(["WhatsApp"]),
    "No se pueden fusionar. Tienen WhatsApp diferentes. Si es la misma persona, quítale el WhatsApp que ya no usa a uno de los dos (en Editar) y vuelve a intentar."
  )
})

test("two Instagram or Facebook accounts can't be merged, and it says so", () => {
  assert.equal(
    mergeBlockedMessage(["Instagram"]),
    "Son dos cuentas de Instagram distintas, cada una con su chat; no se pueden fusionar."
  )
  assert.equal(
    mergeBlockedMessage(["Facebook"]),
    "Son dos cuentas de Facebook distintas, cada una con su chat; no se pueden fusionar."
  )
  assert.equal(
    mergeBlockedMessage(["Instagram", "Facebook"]),
    "Son dos cuentas de Instagram y Facebook distintas, cada una con su chat; no se pueden fusionar."
  )
})

test("with a different Instagram too, removing the WhatsApp is not offered (it would not help)", () => {
  const message = mergeBlockedMessage(["WhatsApp", "Instagram"])!
  assert.match(message, /^Son dos cuentas de Instagram distintas/)
  assert.ok(!/Editar/.test(message))
})

test("the dialog never promises a loss the database refuses (no 'No se conserva')", () => {
  const lost = identifiersLostInMerge(
    { whatsapp_phone: "+573001110060", instagram_id: "ig-1" },
    { whatsapp_phone: "+573001110061", instagram_id: "ig-2" }
  )
  const message = mergeBlockedMessage(lost.map((l) => l.channel))!
  assert.match(message, /no se pueden fusionar/i)
  assert.ok(!/No se conserva/.test(message))
})
