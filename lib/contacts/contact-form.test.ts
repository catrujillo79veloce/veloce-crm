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
  interestsAfterEdit,
  isEditableContact,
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

test("isEditableContact accepts what editableContact builds, nothing else", () => {
  assert.equal(isEditableContact(LOADED), true)
  assert.equal(isEditableContact(editableContact({})), true)
  for (const value of [undefined, null, "x", [], {}, { ...LOADED, interests: "ruta" }, { ...LOADED, status: 1 }]) {
    assert.equal(isEditableContact(value), false, JSON.stringify(value))
  }
  const withoutCity: Record<string, unknown> = { ...LOADED }
  delete withoutCity.city
  assert.equal(isEditableContact(withoutCity), false)
})

test("interests: the user's additions and removals on what is stored now", () => {
  // Nobody else touched them: the list as typed, in the user's order.
  assert.deepEqual(interestsAfterEdit(["ruta", "mtb"], ["ruta", "mtb"], ["mtb", "fit"]), ["mtb", "fit"])
  assert.deepEqual(interestsAfterEdit(null, [], ["fit"]), ["fit"])
  // A merge added "gravel" meanwhile: it stays.
  assert.deepEqual(
    interestsAfterEdit(["ruta", "mtb", "gravel"], ["ruta", "mtb"], ["ruta", "mtb", "fit"]),
    ["ruta", "mtb", "gravel", "fit"]
  )
  assert.deepEqual(interestsAfterEdit(["ruta", "mtb", "gravel"], ["ruta", "mtb"], ["ruta"]), ["ruta", "gravel"])
  // Something added both ways is kept once.
  assert.deepEqual(interestsAfterEdit(["ruta", "fit"], ["ruta"], ["ruta", "fit"]), ["ruta", "fit"])
  // Removed meanwhile by someone else, left alone by the user: stays removed.
  assert.deepEqual(interestsAfterEdit(["mtb"], ["ruta", "mtb"], ["ruta", "mtb", "fit"]), ["mtb", "fit"])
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
