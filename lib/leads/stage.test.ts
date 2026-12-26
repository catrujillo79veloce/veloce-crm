import { test } from "node:test"
import assert from "node:assert/strict"
import { stageChange } from "./stage"

const NOW = new Date("2026-12-26T18:00:00Z")

test("won and lost get the close date", () => {
  for (const s of ["won", "lost"] as const) {
    assert.deepEqual(stageChange(s, NOW), { status: s, closed_at: NOW.toISOString() })
  }
})

test("an open stage clears it, so a reopened lead is not counted as closed", () => {
  for (const s of ["new", "contacted", "qualified", "proposal", "negotiation"] as const) {
    assert.deepEqual(stageChange(s, NOW), { status: s, closed_at: null })
  }
})
