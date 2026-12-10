import { test } from "node:test"
import assert from "node:assert/strict"
import { splitMessage } from "./split-message"

test("short messages are untouched", () => {
  assert.deepEqual(splitMessage("Hola", 950), ["Hola"])
  assert.deepEqual(splitMessage("   ", 950), [])
})

test("long messages split at paragraphs and never exceed the limit", () => {
  const para = "Esta es una frase de prueba sobre bicicletas. ".repeat(12).trim()
  const text = [para, para, para].join("\n\n")
  const parts = splitMessage(text, 950)
  assert.ok(parts.length >= 2)
  for (const p of parts) assert.ok(p.length <= 950, `part too long: ${p.length}`)
  assert.equal(parts.join(" ").replace(/\s+/g, " "), text.replace(/\s+/g, " "))
})

test("a single unbroken block is still cut", () => {
  const parts = splitMessage("a".repeat(2500), 950)
  assert.equal(parts.length, 3)
  assert.ok(parts.every((p) => p.length <= 950))
})
