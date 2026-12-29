import assert from "node:assert/strict"
import { test } from "node:test"
import { cleanCity, formCity } from "@/lib/contacts/city"

test("a city is stored one way, however it was written", () => {
  for (const [raw, stored] of [
    ["Bogotá", "Bogota"],
    ["bogota d.c.", "Bogota"],
    ["BOGOTA", "Bogota"],
    ["Medellín", "Medellin"],
    ["El Poblado", "Medellin"],
    ["Rionegro, Antioquia", "Rionegro"],
    ["Rio Negro", "Rionegro"],
    ["Pasto (Nariño)", "Pasto"],
    ["Cali - Valle", "Cali"],
    ["santiago de cali", "Cali"],
    ["el retiro", "El Retiro"],
    ["carmen de viboral", "Carmen de Viboral"],
    ["El Peñol", "El Peñol"],
    ["Ibagué.", "Ibague"],
  ]) {
    assert.equal(cleanCity(raw), stored, raw)
  }
})

test("what is not a city is not stored", () => {
  for (const raw of [
    "", "  ", null, undefined, "no sé", "No lo dijo", "desconocida", "Colombia", "Antioquia",
    "nombre del municipio", "Calle 10 # 43", "3001234567", "ok",
    "una ciudad con un nombre larguisimo que no existe en ninguna parte",
  ]) {
    assert.equal(cleanCity(raw), null, String(raw))
  }
})

test("a form's city is marked as told; without one it is the default", () => {
  assert.deepEqual(formCity("Montería"), { city: "Monteria", city_source: "form" })
  assert.deepEqual(formCity(null), { city: "Medellin", city_source: null })
})
