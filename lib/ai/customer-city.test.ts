import assert from "node:assert/strict"
import { test } from "node:test"
import {
  alreadyAskedCity,
  askNote,
  cityBlock,
  extractCity,
  getCityContext,
  saveCustomerCity,
  settleCity,
} from "@/lib/ai/customer-city"
import type { createAdminClient } from "@/lib/supabase/admin"

type AdminClient = ReturnType<typeof createAdminClient>

test("the marker is taken out and the city comes back clean", () => {
  assert.deepEqual(
    extractCity("Perfecto, te la enviamos gratis a Bogotá 🚴\n\n[CIUDAD: Bogotá]"),
    { text: "Perfecto, te la enviamos gratis a Bogotá 🚴", city: "Bogota" }
  )
})

test("other markers survive, and a reply without the marker is not touched", () => {
  const both = extractCity("Listo.\n[CIUDAD: Cali]\n[FOTO: Oiz H30]")
  assert.equal(both.city, "Cali")
  assert.match(both.text, /\[FOTO: Oiz H30\]/)
  const plain = "Hola  Juan\n\n\n[CITA: bike_fit_retul | 2026-12-29 17:00 | Juan]"
  assert.deepEqual(extractCity(plain), { text: plain, city: null })
})

test("a marker that names no city is still never sent", () => {
  for (const marker of ["[CIUDAD: no lo dijo]", "[CIUDAD:]", "[CIUDAD]", "[ciudad: Colombia]"]) {
    assert.deepEqual(extractCity(`Claro que si.\n${marker}`), { text: "Claro que si.", city: null })
  }
})

test("we know whether we already asked from our own messages", () => {
  const bot = (content: string) => [{ role: "assistant" as const, content }]
  assert.equal(alreadyAskedCity(bot("Vale $399.000. ¿En qué ciudad estás?")), true)
  assert.equal(alreadyAskedCity(bot("¿Desde qué ciudad nos escribes?")), true)
  assert.equal(alreadyAskedCity(bot("¿A qué ciudad te la enviamos?")), true)
  assert.equal(alreadyAskedCity(bot("La tienda queda en Medellín, ¿qué talla usas?")), false)
  assert.equal(
    alreadyAskedCity([{ role: "user", content: "¿En qué ciudad están ustedes?" }]),
    false,
    "the customer asking is not us asking"
  )
})

test("the prompt asks only when the city is unknown and was not asked", () => {
  assert.match(cityBlock({ knownCity: null, asked: false }), /Preguntasela UNA vez/)
  const asked = cityBlock({ knownCity: null, asked: true })
  assert.match(asked, /no se la vuelvas a preguntar/)
  assert.match(asked, /\[CIUDAD: nombre del municipio\]/)
  const known = cityBlock({ knownCity: "Cali", asked: false })
  assert.match(known, /El cliente esta en Cali/)
  assert.match(known, /NO le preguntes/)
})

function contactReader(result: { data: unknown; error: unknown }): AdminClient {
  const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => result }
  return { from: () => chain } as unknown as AdminClient
}

test("the default Medellin is not a known city; a confirmed one is", async () => {
  const byDefault = await getCityContext(
    contactReader({ data: { city: "Medellin", city_source: null }, error: null }), "c1", [])
  assert.match(byDefault.block, /Todavia no la sabemos/)
  assert.equal(byDefault.mustAsk, true)
  assert.match(askNote(byDefault), /en que ciudad esta/)
  const told = await getCityContext(
    contactReader({ data: { city: "Medellin", city_source: "customer" }, error: null }), "c1", [])
  assert.match(told.block, /El cliente esta en Medellin/)
  assert.equal(told.mustAsk, false)
  assert.equal(askNote(told), "")
})

test("once asked in the chat it is not asked again", async () => {
  const context = await getCityContext(
    contactReader({ data: { city: "Medellin", city_source: null }, error: null }),
    "c1",
    [{ role: "assistant", content: "Vale $399.000. ¿En qué ciudad estás?" }]
  )
  assert.equal(context.mustAsk, false)
})

test("a contact that cannot be read costs the question, never the reply", async () => {
  const nothing = { block: "", mustAsk: false }
  const missingColumn = contactReader({ data: null, error: { code: "42703" } })
  assert.deepEqual(await getCityContext(missingColumn, "c1", []), nothing)
  const down = { from: () => { throw new Error("down") } } as unknown as AdminClient
  assert.deepEqual(await getCityContext(down, "c1", []), nothing)
  await saveCustomerCity(down, "c1", "Cali")
})

const MUST_ASK = { block: "x", mustAsk: true }
const TAURUS =
  "Si, tenemos Berria, en montana 🚵 Es la Berria Taurus S100 y esta en $3.990.000. Dime cuanto mides."

test("a reply with a price that forgot the question gets it (the 28-dic chat)", () => {
  const { text, city } = settleCity(TAURUS, MUST_ASK, "Tienen BERRIA?")
  assert.equal(city, null)
  assert.ok(text.startsWith(TAURUS))
  assert.match(text, /¿Y en qué ciudad estás\?/)
  assert.equal(alreadyAskedCity([{ role: "assistant", content: text }]), true)
})

test("the question is not added twice, nor when it was already known or asked", () => {
  const asked = "Vale $3.990.000. ¿En qué ciudad estás?"
  assert.equal(settleCity(asked, MUST_ASK, "precio?").text, asked)
  assert.equal(settleCity(TAURUS, { block: "x", mustAsk: false }, "Tienen Berria?").text, TAURUS)
})

test("the question is not added when it is not the moment", () => {
  for (const [reply, message] of [
    ["Hola! Que estas buscando?", "hola"],
    [`${TAURUS}\n[ASESOR: pregunta si hay talla M]`, "tienen talla M?"],
    ["El mantenimiento esta en $180.000", "cuanto vale el mantenimiento?"],
    [TAURUS, "ya hice la transferencia"],
    [TAURUS, "la envian a Bogotá?"],
    [TAURUS, "soy de Montería, precio?"],
  ]) {
    assert.equal(settleCity(reply, MUST_ASK, message).text, reply, message)
  }
  assert.deepEqual(settleCity("", MUST_ASK, "hola"), { text: "", city: null })
})

test("a city said and marked is saved and nothing is asked", () => {
  assert.deepEqual(settleCity(`${TAURUS}\n[CIUDAD: Pasto]`, MUST_ASK, "precio? soy pastuso"), {
    text: TAURUS,
    city: "Pasto",
  })
})

test("the city is saved as told by the customer, not over the team's", async () => {
  const calls: unknown[] = []
  const chain = {
    update: (v: unknown) => (calls.push(v), chain),
    eq: (c: string, v: string) => (calls.push([c, v]), chain),
    or: async (f: string) => (calls.push(f), { error: null }),
  }
  const db = { from: () => chain } as unknown as AdminClient
  await saveCustomerCity(db, "c1", "Cali")
  assert.deepEqual(calls, [
    { city: "Cali", city_source: "customer" },
    ["id", "c1"],
    "city_source.is.null,city_source.neq.team",
  ])
  calls.length = 0
  await saveCustomerCity(db, "c1", null)
  assert.deepEqual(calls, [])
})
