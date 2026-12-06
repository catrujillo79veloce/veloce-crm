// ---------------------------------------------------------------------------
// Tests for the catalog description formatter.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { formatDescription } from "@/lib/ai/catalog-context"

test("empty or missing description yields nothing", () => {
  assert.equal(formatDescription(null), "")
  assert.equal(formatDescription(undefined), "")
  assert.equal(formatDescription("  \n "), "")
})

test("a multi-line spec sheet collapses to one line", () => {
  const raw =
    "Bicicleta de ruta italiana carbono.\n\nEspecificaciones técnicas:\nGrupo: Shimano 105 Di2 12 velocidades \nRuedas: Fulcrum aluminio\n\nTallas: \n• 42s: Para estaturas de 155 cm a 161 cm"
  assert.equal(
    formatDescription(raw),
    "Bicicleta de ruta italiana carbono.; Especificaciones técnicas: Grupo: Shimano 105 Di2 12 velocidades; Ruedas: Fulcrum aluminio; Tallas: 42s: Para estaturas de 155 cm a 161 cm"
  )
})

test("a very long description is capped", () => {
  const out = formatDescription("x".repeat(5000))
  assert.equal(out.length, 901)
  assert.ok(out.endsWith("…"))
})
