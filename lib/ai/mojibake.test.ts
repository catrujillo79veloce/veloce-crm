// Tests for the Latin-2 mojibake repair.   npm test

import { test } from "node:test"
import assert from "node:assert/strict"

import { repairMojibake } from "@/lib/ai/mojibake"

/** Builds the broken form the way it happened: UTF-8 bytes read as Latin-2. */
const broken = (s: string) => new TextDecoder("iso-8859-2").decode(new TextEncoder().encode(s))

test("the production example comes back as written", () => {
  const ok = "¡Gracias por las fotos! 😍 ¿Alguna de esas es la que te interesa?"
  assert.notEqual(broken(ok), ok)
  assert.equal(repairMojibake(broken(ok)), ok)
})

test("normal Spanish is never touched", () => {
  for (const s of [
    "¿Cuánto mides? Así te digo tu talla 🚴",
    "Señor Ñuñez, la bici está lista",
    "Precio: $2.599.000 · tallas S, M y L",
    "",
  ]) {
    assert.equal(repairMojibake(s), s)
  }
})

test("a reply with both broken and clean parts gets only the broken parts fixed", () => {
  const s = `${broken("¡Hola!")} Te cuento: la talla M es para 1,70 m 👀`
  assert.equal(repairMojibake(s), "¡Hola! Te cuento: la talla M es para 1,70 m 👀")
})
