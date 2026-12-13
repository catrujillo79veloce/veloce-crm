// ---------------------------------------------------------------------------
// Tests for what the contact form writes: an edit sends only what the user
// changed, guarded by the values the form loaded.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  contactEdit,
  editableContact,
  formFromContact,
  newContactRow,
  type ContactFormData,
  type EditableContact,
} from "@/lib/contacts/contact-form"

// Made-up contact.
const LOADED: EditableContact = {
  first_name: "Cliente",
  last_name: "",
  email: null,
  phone: "",
  whatsapp_phone: "+573001110040",
  source: "instagram",
  city: null,
  neighborhood: null,
  cycling_experience: null,
  bike_type: null,
  interests: ["ruta"],
  status: "active",
}

/** What the form sends after the user changed `edits` (ContactForm's submit). */
function submitted(edits: Partial<ContactFormData> = {}): ContactFormData {
  return { ...formFromContact(LOADED), ...edits }
}

test("a form saved without changes writes nothing", () => {
  assert.deepEqual(contactEdit(submitted(), LOADED), { changes: {}, expected: {} })
})

test("only the field the user changed is written, guarded by its loaded value", () => {
  assert.deepEqual(contactEdit(submitted({ first_name: " Ana " }), LOADED), {
    changes: { first_name: "Ana" },
    expected: { first_name: "Cliente" },
  })
})

test("the same WhatsApp typed another way is no change", () => {
  for (const typed of ["3001110040", "573001110040", "+57 300 111 0040"]) {
    assert.deepEqual(contactEdit(submitted({ whatsapp_phone: typed }), LOADED).changes, {}, typed)
  }
})

test("a new WhatsApp is written normalized, guarded by the old one", () => {
  assert.deepEqual(contactEdit(submitted({ whatsapp_phone: "300 111 0041" }), LOADED), {
    changes: { whatsapp_phone: "+573001110041" },
    expected: { whatsapp_phone: "+573001110040" },
  })
})

test("the guard is the stored value, empty string and null alike", () => {
  const edit = contactEdit(submitted({ phone: "3001110042", email: "a@b.co" }), LOADED)
  assert.deepEqual(edit.expected, { phone: "", email: null })
})

test("clearing a field writes null", () => {
  assert.deepEqual(contactEdit(submitted({ whatsapp_phone: undefined }), LOADED), {
    changes: { whatsapp_phone: null },
    expected: { whatsapp_phone: "+573001110040" },
  })
})

test("interests are written as a list, without a guard", () => {
  assert.deepEqual(contactEdit(submitted({ interests: "ruta, gravel" }), LOADED), {
    changes: { interests: ["ruta", "gravel"] },
    expected: {},
  })
  assert.deepEqual(contactEdit(submitted({ interests: "ruta " }), LOADED).changes, {})
})

test("a city the contact never had stays untouched unless the user types one", () => {
  assert.deepEqual(contactEdit(submitted(), LOADED).changes, {})
  assert.deepEqual(contactEdit(submitted({ city: "Envigado" }), LOADED), {
    changes: { city: "Envigado" },
    expected: { city: null },
  })
})

test("an edit never writes the assignment (the form does not show it)", () => {
  const edit = contactEdit(submitted({ assigned_to: "someone", first_name: "Ana" }), LOADED)
  assert.ok(!("assigned_to" in edit.changes))
})

test("editableContact keeps only the editable fields, untouched", () => {
  const picked = editableContact({ ...LOADED, id: "x", ai_enabled: false } as EditableContact)
  assert.deepEqual(picked, LOADED)
  assert.equal(editableContact({ first_name: "Ana" }).status, null)
})

test("a new contact's row has only what was filled in", () => {
  assert.deepEqual(
    newContactRow({
      first_name: " Ana ",
      last_name: "",
      source: "manual",
      whatsapp_phone: "300 111 0043",
      interests: "ruta, ",
    }),
    {
      first_name: "Ana",
      last_name: "",
      source: "manual",
      city: "Medellin",
      status: "active",
      whatsapp_phone: "+573001110043",
      interests: ["ruta"],
    }
  )
})
