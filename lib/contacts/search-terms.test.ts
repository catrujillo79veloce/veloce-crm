import { test } from "node:test"
import assert from "node:assert/strict"
import { contactSearchFilters, phoneDigits } from "./search-terms"

test("each word is its own filter, so name + surname matches", () => {
  const filters = contactSearchFilters("Juan Pérez")
  assert.equal(filters.length, 2)
  assert.ok(filters[0].includes("first_name.ilike.%Juan%"))
  assert.ok(filters[1].includes("last_name.ilike.%Pérez%"))
})

test("characters that break the or=() syntax are dropped", () => {
  const filters = contactSearchFilters('Pérez, (Juan) "x"%')
  assert.equal(filters.length, 3)
  for (const f of filters) assert.equal(f.split(",").length, 7)
  assert.ok(!filters.join("").includes("("))
})

test("nothing searchable gives no filters", () => {
  assert.deepEqual(contactSearchFilters("  ,() "), [])
})

test("an email and a phone survive", () => {
  assert.ok(contactSearchFilters("a.b@c.co")[0].includes("email.ilike.%a.b@c.co%"))
  assert.ok(contactSearchFilters("57300")[0].includes("phone.ilike.%57300%"))
})

test("a phone is found however it is typed", () => {
  for (const typed of ["+57 300 000 0101", "300 000 0101", "300-000-0101", "573000000101"]) {
    assert.equal(phoneDigits(typed), "3000000101")
    assert.equal(contactSearchFilters(typed).length, 1)
  }
  assert.equal(phoneDigits("000 0101"), "0000101")
})

test("names and very short numbers are not phones", () => {
  assert.equal(phoneDigits("Ana 300"), null)
  assert.equal(phoneDigits("29"), null)
})
