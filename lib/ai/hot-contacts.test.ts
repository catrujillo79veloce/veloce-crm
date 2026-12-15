// ---------------------------------------------------------------------------
// Tests for the hot-contact list and the time-boxed sweep the daily cron
// (/api/cron/followups) uses: the list must be complete and newest first, and
// the sweep must reach every contact when there is time, stop at its
// deadline when there is not, and never let one failure stop the rest.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  hotContactIds,
  hotContacts,
  lastHotTagAt,
  sweepUntil,
  SWEEP_CONCURRENCY,
} from "@/lib/ai/hot-contacts"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"

const TAGS: Row[] = [
  { id: "t-interes", name: "interes_compra" },
  { id: "t-separar", name: "separar_bici" },
  { id: "t-visita", name: "agendar_visita" },
  { id: "t-otro", name: "soporte" },
]

const day = (n: number) => new Date(Date.UTC(2026, 7, 1) + n * 86_400_000).toISOString()

test("hot contacts come once each, the most recently tagged first", async () => {
  const db = new FakeSupabase({
    crm_tags: TAGS,
    crm_contact_tags: [
      { contact_id: "old", tag_id: "t-interes", applied_at: day(1) },
      { contact_id: "new", tag_id: "t-interes", applied_at: day(30) },
      // Tagged long ago, tagged again yesterday: counts as recent, once.
      { contact_id: "again", tag_id: "t-interes", applied_at: day(2) },
      { contact_id: "again", tag_id: "t-separar", applied_at: day(40) },
      { contact_id: "mid", tag_id: "t-visita", applied_at: day(10) },
      // Not a buying-intent tag.
      { contact_id: "cold", tag_id: "t-otro", applied_at: day(50) },
    ],
  })
  assert.deepEqual(await hotContactIds(db.client), ["again", "new", "mid", "old"])
  // Each with the time of its newest hot tag (what the pipeline compares
  // with a closed lead), read in the same pass.
  assert.deepEqual(await hotContacts(db.client), [
    { id: "again", lastHotAt: day(40) },
    { id: "new", lastHotAt: day(30) },
    { id: "mid", lastHotAt: day(10) },
    { id: "old", lastHotAt: day(1) },
  ])
  assert.equal(await lastHotTagAt(db.client, "again"), day(40))
  assert.equal(await lastHotTagAt(db.client, "cold"), null)
})

test("past PostgREST's 1,000-row limit the list is still complete", async () => {
  const rows: Row[] = []
  for (let i = 0; i < 1_300; i++) {
    const id = `c-${String(i).padStart(4, "0")}`
    rows.push({ contact_id: id, tag_id: "t-interes", applied_at: day(i % 90) })
    if (i % 2 === 0) rows.push({ contact_id: id, tag_id: "t-visita", applied_at: day(i % 90) })
  }
  const db = new FakeSupabase({ crm_tags: TAGS, crm_contact_tags: rows })
  const pages: number[] = []
  const realFrom = db.from.bind(db)
  db.from = (table: string) => {
    if (table === "crm_contact_tags") pages.push(pages.length)
    return realFrom(table)
  }

  const ids = await hotContactIds(db.client)
  assert.equal(ids.length, 1_300)
  assert.equal(new Set(ids).size, 1_300)
  assert.equal(pages.length, 2, "1,950 rows: two pages of up to 1,000")
  // Newest first: the first contact is one tagged on the latest day.
  assert.equal(rows.find((r) => r.contact_id === ids[0])?.applied_at, day(89))
  assert.equal(rows.find((r) => r.contact_id === ids[ids.length - 1])?.applied_at, day(0))
})

test("no hot tags defined: nothing to sweep", async () => {
  const db = new FakeSupabase({ crm_tags: [], crm_contact_tags: [] })
  assert.deepEqual(await hotContactIds(db.client), [])
})

test("with time to spare every item is worked, in order, a few at a time", async () => {
  const items = Array.from({ length: 20 }, (_, i) => i)
  const started: number[] = []
  let inFlight = 0
  let most = 0
  const result = await sweepUntil(
    items,
    async (i) => {
      started.push(i)
      most = Math.max(most, ++inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight--
    },
    { deadline: Date.now() + 60_000 }
  )
  assert.deepEqual(result, { processed: 20, total: 20, cut: false })
  assert.deepEqual(started, items)
  assert.equal(most, SWEEP_CONCURRENCY)
})

test("no item is started once the deadline has passed; started ones finish", async () => {
  let clock = 0
  const done: number[] = []
  const result = await sweepUntil(
    Array.from({ length: 10 }, (_, i) => i),
    async (i) => {
      clock += 1_000 // each item takes a second
      done.push(i)
    },
    { deadline: 3_500, concurrency: 1, now: () => clock }
  )
  // Started at 0, 1, 2 and 3 s; at 4 s the deadline (3.5 s) has passed.
  assert.deepEqual(done, [0, 1, 2, 3])
  assert.deepEqual(result, { processed: 4, total: 10, cut: true })
})

test("a deadline already past starts nothing", async () => {
  const result = await sweepUntil([1, 2, 3], async () => assert.fail("started"), {
    deadline: Date.now() - 1,
  })
  assert.deepEqual(result, { processed: 0, total: 3, cut: true })
})

test("an item that answers stop is given back and ends the sweep", async () => {
  const seen: number[] = []
  const result = await sweepUntil(
    [1, 2, 3, 4, 5],
    async (i) => {
      seen.push(i)
      return i === 2 ? "stop" : undefined
    },
    { deadline: Date.now() + 60_000, concurrency: 1 }
  )
  assert.deepEqual(seen, [1, 2])
  assert.deepEqual(result, { processed: 1, total: 5, cut: true })
})

test("one item failing does not stop the others", async () => {
  const done: number[] = []
  const originalError = console.error
  console.error = () => {}
  try {
    const result = await sweepUntil(
      [1, 2, 3],
      async (i) => {
        if (i === 2) throw new Error("fetch failed")
        done.push(i)
      },
      { deadline: Date.now() + 60_000 }
    )
    assert.deepEqual(done, [1, 3])
    assert.deepEqual(result, { processed: 3, total: 3, cut: false })
  } finally {
    console.error = originalError
  }
})
