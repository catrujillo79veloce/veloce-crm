// ---------------------------------------------------------------------------
// Tests for the merge dialog's error messages: Spanish, never Postgres's text.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { mergeFailure } from "@/lib/contacts/merge-errors"

test("a user outside the team is told they can't merge", () => {
  assert.equal(mergeFailure({ code: "P0001", message: "permiso denegado" }).status, 403)
  assert.equal(
    mergeFailure({ code: "42501", message: "permission denied for function crm_merge_contacts" })
      .status,
    403
  )
})

test("a contact that no longer exists is a 404", () => {
  for (const message of [
    "contacto no encontrado: 1b2c",
    "el contacto 1b2c no existe",
    "contact not found",
    "keeper or duplicate missing",
  ]) {
    const failure = mergeFailure({ code: "P0001", message })
    assert.equal(failure.status, 404, message)
    assert.match(failure.error, /ya no existe/)
  }
  assert.equal(mergeFailure({ code: "P0002", message: "query returned no rows" }).status, 404)
})

test("merging a contact into itself is refused (008 raises it with 22023)", () => {
  for (const code of ["22023", "P0001"]) {
    const failure = mergeFailure({ code, message: "no se puede fusionar un contacto consigo mismo" })
    assert.equal(failure.status, 400, code)
    assert.equal(failure.error, "No puedes fusionar un contacto consigo mismo.", code)
  }
})

test("missing ids (008's other 22023) are a 400, not a 500", () => {
  const failure = mergeFailure({ code: "22023", message: "faltan los contactos a fusionar" })
  assert.equal(failure.status, 400)
  assert.match(failure.error, /No se cambió nada/)
})

test("the errors migration 008 raises, with their real codes", () => {
  assert.equal(mergeFailure({ code: "42501", message: "permiso denegado" }).status, 403)
  assert.equal(
    mergeFailure({
      code: "P0002",
      message: "contacto no encontrado: 11111111-1111-4111-8111-111111111111",
    }).status,
    404
  )
})

test("busy rows, races and unique conflicts are a 409 that says nothing changed", () => {
  for (const code of ["55P03", "40P01", "40001", "57014", "23505", "23503"]) {
    const failure = mergeFailure({ code, message: "whatever Postgres says" })
    assert.equal(failure.status, 409, code)
    assert.match(failure.error, /No se cambió nada/, code)
  }
})

test("the function not installed yet is a 503, not a crash", () => {
  assert.equal(
    mergeFailure({
      code: "PGRST202",
      message: "Could not find the function public.crm_merge_contacts",
    }).status,
    503
  )
  assert.equal(mergeFailure({ code: "42883", message: "function does not exist" }).status, 503)
})

test("a malformed id is a 400", () => {
  assert.equal(
    mergeFailure({ code: "22P02", message: 'invalid input syntax for type uuid: "x"' }).status,
    400
  )
})

test("wording only counts when the function raised it", () => {
  // A real database error whose text happens to say "missing".
  const failure = mergeFailure({ code: "42P01", message: "missing FROM-clause entry" })
  assert.equal(failure.status, 500)
})

test("anything else is a 500 in Spanish that does not promise nothing changed", () => {
  for (const err of [
    { code: "XX000", message: "internal error" },
    { message: "TypeError: fetch failed" },
    null,
    undefined,
  ]) {
    const failure = mergeFailure(err)
    assert.equal(failure.status, 500)
    assert.match(failure.error, /^No se pudo completar la fusión/)
  }
})

test("no message ever carries Postgres's own text", () => {
  const raw = 'duplicate key value violates unique constraint "crm_contacts_whatsapp_key_unique"'
  for (const code of ["23505", "XX000", "P0001", ""]) {
    assert.ok(!mergeFailure({ code, message: raw }).error.includes("duplicate key"), code)
  }
})

test("two contacts with different WhatsApp, Instagram or Facebook are a 409 that names it", () => {
  for (const channel of ["WhatsApp", "Instagram", "Facebook"]) {
    const failure = mergeFailure({
      code: "22023",
      message: `los contactos tienen ${channel} diferentes`,
      details: "whatsapp_phone",
    })
    assert.equal(failure.status, 409, channel)
    assert.match(failure.error, new RegExp(`tienen ${channel} diferentes`))
    assert.match(failure.error, /No se cambió nada/)
  }
  // Only when the function raised it.
  assert.equal(
    mergeFailure({ code: "XX000", message: "los contactos tienen WhatsApp diferentes" }).status,
    500
  )
})
