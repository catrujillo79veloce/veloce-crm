// ---------------------------------------------------------------------------
// Tests for the contact form's "that WhatsApp already exists" answer.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  findContactWithWhatsApp,
  whatsappLookupForms,
  whatsappTakenMessage,
} from "@/lib/contacts/form-conflicts"
import { FakeSupabase } from "@/lib/test-support/fake-supabase"

// Made-up phones and WhatsApp user ids.
const HIDDEN = "CO.1234567890123456"

test("a Colombian mobile is looked up in every form the unique key treats as equal", () => {
  for (const typed of ["+573001110030", "573001110030", "3001110030", "300 111 0030"]) {
    assert.deepEqual(
      [...whatsappLookupForms(typed)].sort(),
      ["+573001110030", "3001110030", "573001110030"],
      typed
    )
  }
})

test("a foreign number is looked up with and without +", () => {
  assert.deepEqual([...whatsappLookupForms("+5215511100300")].sort(), [
    "+5215511100300",
    "5215511100300",
  ])
})

test("a hidden number is looked up as its id and its old digits-only form", () => {
  assert.deepEqual(whatsappLookupForms(HIDDEN), [HIDDEN, "1234567890123456"])
})

test("nothing to look up for an empty address", () => {
  assert.deepEqual(whatsappLookupForms(""), [])
  assert.deepEqual(whatsappLookupForms("abc"), [])
})

function db() {
  return new FakeSupabase({
    crm_contacts: [
      {
        id: "editing",
        first_name: "Ana",
        last_name: "Prueba",
        whatsapp_phone: "+573001110031",
        created_at: "2026-11-01T10:00:00.000Z",
      },
      {
        id: "other",
        first_name: "Beto",
        last_name: "Ejemplo",
        whatsapp_phone: "573001110030",
        created_at: "2026-11-02T10:00:00.000Z",
      },
      {
        id: "newer-copy",
        first_name: "Beto",
        last_name: "",
        whatsapp_phone: "+573001110030",
        created_at: "2026-11-03T10:00:00.000Z",
      },
      {
        id: "hidden",
        first_name: "Cliente",
        last_name: "oculto …3456",
        whatsapp_phone: HIDDEN,
        created_at: "2026-11-04T10:00:00.000Z",
      },
    ],
  })
}

test("finds the oldest contact that has the WhatsApp, whatever form it was typed in", async () => {
  const fake = db()
  const found = await findContactWithWhatsApp(fake.client, "300 111 0030")
  assert.equal(found?.id, "other")
  assert.equal(found?.first_name, "Beto")
})

test("editing a contact never finds the contact itself", async () => {
  const fake = db()
  assert.equal(await findContactWithWhatsApp(fake.client, "3001110031", "editing"), null)
  assert.equal(
    (await findContactWithWhatsApp(fake.client, "+573001110030", "other"))?.id,
    "newer-copy"
  )
})

test("finds a hidden-number customer by its id", async () => {
  const fake = db()
  assert.equal((await findContactWithWhatsApp(fake.client, HIDDEN))?.id, "hidden")
})

test("no match, no contact", async () => {
  const fake = db()
  assert.equal(await findContactWithWhatsApp(fake.client, "3001110099"), null)
  assert.equal(await findContactWithWhatsApp(fake.client, ""), null)
})

test("the message names the contact, in Spanish", () => {
  assert.equal(
    whatsappTakenMessage({ id: "x", first_name: "Beto", last_name: "Ejemplo" }),
    "Ya existe un contacto con ese WhatsApp: Beto Ejemplo (ábrelo en Contactos o fusiónalos)."
  )
  assert.equal(
    whatsappTakenMessage({ id: "x", first_name: "Beto", last_name: "" }),
    "Ya existe un contacto con ese WhatsApp: Beto (ábrelo en Contactos o fusiónalos)."
  )
  assert.match(
    whatsappTakenMessage({ id: "x", first_name: " ", last_name: null }),
    /: sin nombre \(/
  )
})

test("without the other contact, the message still says what happened", () => {
  assert.equal(
    whatsappTakenMessage(null),
    "Ya existe otro contacto con ese WhatsApp (búscalo en Contactos o fusiónalos)."
  )
})
