// ---------------------------------------------------------------------------
// Tests for the contact form's "that WhatsApp already exists" answer.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  findContactWithWhatsApp,
  whatsappLookupPattern,
  whatsappTakenMessage,
} from "@/lib/contacts/form-conflicts"
import { whatsappKey } from "@/lib/contacts/identity"
import { FakeSupabase } from "@/lib/test-support/fake-supabase"

// Made-up phones and WhatsApp user ids.
const HIDDEN = "CO.1234567890123456"

test("the lookup pattern is the last 10 digits of the key", () => {
  for (const typed of ["+573001110030", "573001110030", "3001110030", "300 111 0030", "+3001110030"]) {
    assert.equal(whatsappLookupPattern(typed), "%3001110030", typed)
  }
  assert.equal(whatsappLookupPattern(HIDDEN), "%7890123456")
  assert.equal(whatsappLookupPattern("1234567890123456"), "%7890123456")
  assert.equal(whatsappLookupPattern("12345"), "%12345")
})

test("nothing to look up for an address without digits", () => {
  assert.equal(whatsappLookupPattern(""), null)
  assert.equal(whatsappLookupPattern("abc"), null)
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
      {
        // Same last 10 digits as "other", another country: another customer.
        id: "foreign",
        first_name: "Caro",
        last_name: "Fuera",
        whatsapp_phone: "+523001110032",
        created_at: "2026-10-01T10:00:00.000Z",
      },
      {
        // A hidden id whose digits end like a Colombian mobile.
        id: "hidden-tail",
        first_name: "Cliente",
        last_name: "oculto …0033",
        whatsapp_phone: "CO.1234563001110033",
        created_at: "2026-10-01T10:00:00.000Z",
      },
    ],
  })
}

test("finds the oldest contact that has the WhatsApp, whatever form it was typed in", async () => {
  const fake = db()
  for (const typed of ["300 111 0030", "+573001110030", "573001110030", "+3001110030"]) {
    const found = await findContactWithWhatsApp(fake.client, typed)
    assert.equal(found?.id, "other", typed)
    assert.equal(found?.first_name, "Beto", typed)
  }
})

test("finds exactly what the unique key calls equal, and nothing else", async () => {
  const fake = db()
  for (const row of fake.table("crm_contacts")) {
    const found = await findContactWithWhatsApp(fake.client, row.whatsapp_phone, row.id)
    const twin = fake
      .table("crm_contacts")
      .filter((r) => r.id !== row.id && whatsappKey(r.whatsapp_phone) === whatsappKey(row.whatsapp_phone))
      .sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
    assert.equal(found?.id ?? null, twin?.id ?? null, row.id)
  }
})

test("the same last digits in another country's number are another customer", async () => {
  const fake = db()
  assert.equal(await findContactWithWhatsApp(fake.client, "+573001110032"), null)
  assert.equal((await findContactWithWhatsApp(fake.client, "+523001110032"))?.id, "foreign")
})

test("a hidden id whose digits end like a phone never takes that phone's contact", async () => {
  const fake = db()
  assert.equal(await findContactWithWhatsApp(fake.client, "3001110033"), null)
  assert.equal((await findContactWithWhatsApp(fake.client, "CO.1234563001110033"))?.id, "hidden-tail")
})

test("editing a contact never finds the contact itself", async () => {
  const fake = db()
  assert.equal(await findContactWithWhatsApp(fake.client, "3001110031", "editing"), null)
  assert.equal(
    (await findContactWithWhatsApp(fake.client, "+573001110030", "other"))?.id,
    "newer-copy"
  )
})

test("finds a hidden-number customer by its id, its old digits-only form or another prefix", async () => {
  const fake = db()
  for (const typed of [HIDDEN, "1234567890123456", "XX.1234567890123456"]) {
    assert.equal((await findContactWithWhatsApp(fake.client, typed))?.id, "hidden", typed)
  }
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
