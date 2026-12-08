import { test } from "node:test"
import assert from "node:assert/strict"
import { mergePhones } from "./operators"

test("mergePhones normalizes, de-duplicates and keeps the primary first", () => {
  assert.deepEqual(
    mergePhones(["573176354893"], ["+57 317 635 4893", "57 300 000 0000", 12, "123"]),
    ["573176354893", "573000000000"]
  )
})
