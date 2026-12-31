// Tests for the holiday block.   npm test

import { test } from "node:test"
import assert from "node:assert/strict"

import { getSeasonBlock } from "@/lib/ai/season"

// Noon in Colombia (UTC-5) on the given date.
const at = (ymd: string) => new Date(`${ymd}T17:00:00Z`)

test("23-dic: Christmas greeting and tomorrow's special hours", () => {
  const b = getSeasonBlock(at("2026-12-23"))
  assert.ok(b.includes("Feliz Navidad"))
  assert.ok(b.includes("10:00 AM a 5:00 PM"))
  assert.ok(b.includes("2026-12-24"))
})

test("23-dic also tells that 25-dic is closed and 26-dic is unconfirmed", () => {
  const b = getSeasonBlock(at("2026-12-23"))
  assert.ok(b.includes("NO abre (es festivo"))
  assert.ok(b.includes("asesor les confirma"))
})

test("past days drop out of the block", () => {
  assert.ok(!getSeasonBlock(at("2026-12-25")).includes("5:00 PM"))
  assert.ok(!getSeasonBlock(at("2026-12-27")).includes("2026-12-26"))
})

test("27 to 29-dic: no greeting yet, only the 1-ene closing", () => {
  const b = getSeasonBlock(at("2026-12-28"))
  assert.ok(!b.includes("SALUDO"))
  assert.ok(b.includes("2027-01-01"))
})

test("from 30-dic to 1-ene it wishes a happy new year", () => {
  const b = getSeasonBlock(at("2026-12-30"))
  assert.ok(b.includes("Feliz Año Nuevo"))
  assert.ok(!b.includes("Feliz Navidad"))
  assert.ok(getSeasonBlock(at("2027-01-01")).includes("Feliz Año Nuevo"))
  assert.ok(b.includes("2027-01-01") && b.includes("Ano Nuevo)"))
})

test("2-ene (Saturday) is closed too and the shop is back on Monday 4", () => {
  for (const day of ["2026-12-31", "2027-01-02"]) {
    const b = getSeasonBlock(at(day))
    assert.ok(b.includes("2027-01-02"), day)
    assert.ok(b.includes("lunes 4 de enero"), day)
  }
})

test("4-ene: normal hours but no Indoor classes", () => {
  for (const day of ["2026-12-31", "2027-01-03", "2027-01-04"]) {
    const line = getSeasonBlock(at(day))
      .split("\n")
      .find((l) => l.includes("(2027-01-04)"))
    assert.ok(line?.includes("NO hay clases de Indoor"), day)
    assert.ok(line?.includes("10:00 AM a 7:00 PM"), day)
  }
})

test("after 4-ene the block disappears by itself", () => {
  assert.equal(getSeasonBlock(at("2027-01-05")), "")
})

test("31-dic: short day until 3 PM, told until that day is over", () => {
  assert.ok(getSeasonBlock(at("2026-12-28")).includes("10:00 AM a 3:00 PM"))
  assert.ok(getSeasonBlock(at("2026-12-31")).includes("10:00 AM a 3:00 PM"))
  assert.ok(getSeasonBlock(at("2026-12-30")).includes("NO hay clases de Indoor"))
  assert.ok(!getSeasonBlock(at("2027-01-01")).includes("3:00 PM"))
})
