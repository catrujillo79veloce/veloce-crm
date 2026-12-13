// ---------------------------------------------------------------------------
// Tests for saving the contact form and the quick status change against the
// unique WhatsApp index, merges and concurrent changes.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  formFromContact,
  editableContact,
  type ContactFormData,
  type EditableContact,
} from "@/lib/contacts/contact-form"
import {
  CHANGED_MEANWHILE,
  insertContact,
  saveContactEdit,
  setContactStatus,
} from "@/lib/contacts/save-contact"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"
import { mergeLog, stubClient } from "@/lib/test-support/client-stubs"

// Made-up contacts and phones.
const ANA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const BETO = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const GONE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
const MERGED = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"

function contact(row: Row): Row {
  return {
    last_name: "",
    email: null,
    phone: null,
    whatsapp_phone: null,
    source: "manual",
    city: "Medellin",
    neighborhood: null,
    cycling_experience: null,
    bike_type: null,
    interests: [],
    status: "active",
    assigned_to: null,
    created_at: "2026-11-01T10:00:00.000Z",
    ...row,
  }
}

function db() {
  return new FakeSupabase({
    crm_contacts: [
      contact({ id: ANA, first_name: "Ana", instagram_id: "ig-ana" }),
      contact({
        id: BETO,
        first_name: "Beto",
        last_name: "Ejemplo",
        whatsapp_phone: "+573001110050",
        created_at: "2026-11-02T10:00:00.000Z",
      }),
    ],
  })
}

const UNIQUE = {
  code: "23505",
  message: 'duplicate key value violates unique constraint "crm_contacts_whatsapp_key_unique"',
}

const row = (fake: FakeSupabase, id: string) => fake.table("crm_contacts").find((r) => r.id === id)

/** The edit form for a contact as it was loaded, with the user's `edits`. */
function editOf(loaded: Row, edits: Partial<ContactFormData>) {
  const original = editableContact(loaded)
  return { form: { ...formFromContact(original), ...edits }, original }
}

// --- create ----------------------------------------------------------------

test("creating a contact with a WhatsApp another contact has names that contact", async () => {
  const fake = db()
  const { client } = stubClient(fake, { failWrites: { table: "crm_contacts", error: UNIQUE } })
  const result = await insertContact(client, {
    first_name: "Beto",
    last_name: "",
    source: "manual",
    whatsapp_phone: "300 111 0050",
  })
  assert.deepEqual(result, {
    success: false,
    error: "Ya existe un contacto con ese WhatsApp: Beto Ejemplo (ábrelo en Contactos o fusiónalos).",
    existingContactId: BETO,
  })
})

test("a create refused by the database never shows Postgres's text", async () => {
  for (const error of [
    { code: "XX000", message: "internal error" },
    { code: "23505", message: 'duplicate key value violates unique constraint "x"' },
  ]) {
    const { client } = stubClient(db(), { failWrites: { table: "crm_contacts", error } })
    const result = await insertContact(client, { first_name: "Eva", last_name: "", source: "manual" })
    assert.equal(result.success, false)
    assert.ok(!/duplicate|internal|constraint/i.test(result.error ?? ""), result.error)
  }
  const { client } = stubClient(db(), {
    failWrites: { table: "crm_contacts", error: { code: "42501", message: "new row violates row-level security policy" } },
  })
  assert.equal(
    (await insertContact(client, { first_name: "Eva", last_name: "", source: "manual" })).error,
    "No tienes permiso para guardar contactos."
  )
})

test("a new contact is saved and its id returned", async () => {
  const fake = db()
  const result = await insertContact(fake.client, {
    first_name: "Eva",
    last_name: "",
    source: "manual",
    whatsapp_phone: "3001110051",
  })
  assert.equal(result.success, true)
  assert.equal(row(fake, result.id!)?.whatsapp_phone, "+573001110051")
})

test("the form's own checks come first", async () => {
  const fake = db()
  assert.equal(
    (await insertContact(fake.client, { first_name: " ", last_name: "", source: "manual" })).error,
    "El nombre es obligatorio"
  )
  assert.equal(
    (await insertContact(fake.client, { first_name: "Eva", last_name: "", source: "manual", email: "x" })).error,
    "El formato de correo no es valido"
  )
  assert.equal(fake.table("crm_contacts").length, 2)
})

// --- edit ------------------------------------------------------------------

test("an edit writes only what the user changed", async () => {
  const fake = db()
  const { form, original } = editOf(row(fake, BETO)!, { last_name: "Nuevo" })
  // Meanwhile the bot paused this contact and someone assigned it.
  Object.assign(row(fake, BETO)!, { assigned_to: "member-1", ai_enabled: false })

  assert.deepEqual(await saveContactEdit(fake.client, BETO, form, original), { success: true })
  const saved = row(fake, BETO)!
  assert.equal(saved.last_name, "Nuevo")
  assert.equal(saved.assigned_to, "member-1")
  assert.equal(saved.ai_enabled, false)
})

test("a form opened before a merge does not undo what the merge gave the contact", async () => {
  const fake = db()
  // Ana's form is open: Instagram contact, no WhatsApp, active.
  const { form, original } = editOf(row(fake, ANA)!, { last_name: "Prueba" })
  // A copy with WhatsApp and "No contactar" is merged into Ana.
  Object.assign(row(fake, ANA)!, { whatsapp_phone: "+573001110052", status: "do_not_contact" })

  assert.equal((await saveContactEdit(fake.client, ANA, form, original)).success, true)
  const saved = row(fake, ANA)!
  assert.equal(saved.last_name, "Prueba")
  assert.equal(saved.whatsapp_phone, "+573001110052")
  assert.equal(saved.status, "do_not_contact")
})

test("changing a field someone else changed meanwhile saves nothing and says so", async () => {
  const fake = db()
  const { form, original } = editOf(row(fake, ANA)!, { status: "inactive", last_name: "Prueba" })
  Object.assign(row(fake, ANA)!, { status: "do_not_contact" })

  assert.deepEqual(await saveContactEdit(fake.client, ANA, form, original), {
    success: false,
    error: CHANGED_MEANWHILE,
  })
  assert.equal(row(fake, ANA)!.status, "do_not_contact")
  assert.equal(row(fake, ANA)!.last_name, "")
})

test("an edit to a WhatsApp another contact has names that contact, never itself", async () => {
  const fake = db()
  const { client } = stubClient(fake, { failWrites: { table: "crm_contacts", error: UNIQUE } })
  const { form, original } = editOf(row(fake, ANA)!, { whatsapp_phone: "+573001110050" })
  // Ana (older than Beto) already holds that WhatsApp in another form, as a
  // copy saved before the unique index could: the message must still name Beto.
  row(fake, ANA)!.whatsapp_phone = "3001110050"
  assert.deepEqual(await saveContactEdit(client, ANA, form, original), {
    success: false,
    error: "Ya existe un contacto con ese WhatsApp: Beto Ejemplo (ábrelo en Contactos o fusiónalos).",
    existingContactId: BETO,
  })
})

test("editing a contact merged away meanwhile points to the one that kept it", async () => {
  const fake = db()
  const loaded = contact({ id: MERGED, first_name: "Copia" })
  const { client, rpcCalls } = stubClient(fake, { rpc: mergeLog({ [MERGED]: BETO }) })
  const { form, original } = editOf(loaded, { last_name: "X" })
  const result = await saveContactEdit(client, MERGED, form, original)
  assert.equal(result.success, false)
  assert.match(result.error!, /se fusionó con otro mientras lo editabas/)
  assert.equal(result.existingContactId, BETO)
  assert.deepEqual(rpcCalls, [{ fn: "crm_contact_merged_into", args: { p_id: MERGED } }])
})

test("editing a contact deleted meanwhile says it no longer exists", async () => {
  const { client } = stubClient(db(), { rpc: mergeLog({}) })
  const { form, original } = editOf(contact({ id: GONE, first_name: "Nadie" }), { last_name: "X" })
  assert.deepEqual(await saveContactEdit(client, GONE, form, original), {
    success: false,
    error: "Este contacto ya no existe; los cambios no se guardaron.",
    existingContactId: undefined,
  })
})

// --- a page loaded before the form sent `original` --------------------------

test("an edit from an older page (no original) saves the whole form, as before", async () => {
  const fake = db()
  row(fake, BETO)!.assigned_to = "member-1"
  // What that page sends: every field as shown, with the user's edits.
  const form: ContactFormData = {
    ...formFromContact(editableContact(row(fake, BETO)!)),
    first_name: "Roberto",
    interests: "ruta, mtb",
    assigned_to: "",
  }
  assert.deepEqual(await saveContactEdit(fake.client, BETO, form, undefined), { success: true })
  const saved = row(fake, BETO)!
  assert.equal(saved.first_name, "Roberto")
  assert.equal(saved.last_name, "Ejemplo")
  assert.equal(saved.whatsapp_phone, "+573001110050")
  assert.deepEqual(saved.interests, ["ruta", "mtb"])
  assert.equal(saved.assigned_to, "member-1")
})

test("an original without the expected shape is treated as missing, never a crash", async () => {
  for (const original of [null, {}, { ...editableContact(contact({ first_name: "Beto" })), interests: "ruta" }]) {
    const fake = db()
    const form = { ...formFromContact(editableContact(row(fake, BETO)!)), last_name: "Nuevo" }
    const result = await saveContactEdit(fake.client, BETO, form, original as unknown as EditableContact)
    assert.deepEqual(result, { success: true }, JSON.stringify(original))
    assert.equal(row(fake, BETO)!.last_name, "Nuevo")
  }
})

test("an edit from an older page on a contact merged away points to the one that kept it", async () => {
  const { client } = stubClient(db(), { rpc: mergeLog({ [MERGED]: BETO }) })
  const form = { ...formFromContact(editableContact(contact({ id: MERGED, first_name: "Copia" }))), last_name: "X" }
  const result = await saveContactEdit(client, MERGED, form, undefined)
  assert.equal(result.success, false)
  assert.equal(result.existingContactId, BETO)
})

// --- interests ---------------------------------------------------------------

test("interests a merge added while the form was open survive the user's edit", async () => {
  const fake = db()
  row(fake, ANA)!.interests = ["ruta", "mtb"]
  const { form, original } = editOf(row(fake, ANA)!, { interests: "ruta, mtb, fit" })
  // A copy with "gravel" is merged into Ana meanwhile.
  row(fake, ANA)!.interests = ["ruta", "mtb", "gravel"]

  assert.deepEqual(await saveContactEdit(fake.client, ANA, form, original), { success: true })
  assert.deepEqual(row(fake, ANA)!.interests, ["ruta", "mtb", "gravel", "fit"])
})

test("an interest the user removed goes, even if a merge added others meanwhile", async () => {
  const fake = db()
  row(fake, ANA)!.interests = ["ruta", "mtb"]
  const { form, original } = editOf(row(fake, ANA)!, { interests: "ruta" })
  row(fake, ANA)!.interests = ["ruta", "mtb", "gravel"]

  assert.equal((await saveContactEdit(fake.client, ANA, form, original)).success, true)
  assert.deepEqual(row(fake, ANA)!.interests, ["ruta", "gravel"])
})

test("interests nobody else touched are saved as the user typed them", async () => {
  const fake = db()
  row(fake, ANA)!.interests = ["ruta", "mtb"]
  const { form, original } = editOf(row(fake, ANA)!, { interests: "mtb, gravel" })

  assert.equal((await saveContactEdit(fake.client, ANA, form, original)).success, true)
  assert.deepEqual(row(fake, ANA)!.interests, ["mtb", "gravel"])
})

// --- quick status ----------------------------------------------------------

test("the quick status change saves the status", async () => {
  const fake = db()
  assert.deepEqual(await setContactStatus(fake.client, ANA, "inactive"), { success: true })
  assert.equal(row(fake, ANA)!.status, "inactive")
})

test('"No contactar" on a contact merged away goes to the one that kept the customer', async () => {
  const fake = db()
  const { client } = stubClient(fake, { rpc: mergeLog({ [MERGED]: BETO }) })
  assert.deepEqual(await setContactStatus(client, MERGED, "do_not_contact"), {
    success: true,
    appliedTo: BETO,
  })
  assert.equal(row(fake, BETO)!.status, "do_not_contact")
})

test("any other status on a contact merged away is refused, the survivor untouched", async () => {
  const fake = db()
  row(fake, BETO)!.status = "do_not_contact"
  const { client } = stubClient(fake, { rpc: mergeLog({ [MERGED]: BETO }) })
  const result = await setContactStatus(client, MERGED, "active")
  assert.equal(result.success, false)
  assert.match(result.error!, /se fusionó con otro y el estado no cambió/)
  assert.equal(row(fake, BETO)!.status, "do_not_contact")
})

test("the status of a contact that no longer exists is not reported as saved", async () => {
  const { client } = stubClient(db(), { rpc: mergeLog({}) })
  assert.deepEqual(await setContactStatus(client, GONE, "do_not_contact"), {
    success: false,
    error: "Este contacto ya no existe. Recarga la página.",
  })
})
