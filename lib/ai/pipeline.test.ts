// ---------------------------------------------------------------------------
// Tests for the daily pipeline sweep (step 0 of /api/cron/followups): every
// hot contact gets a lead when there is time, the newest-tagged go first when
// there is not, and the sweep does not look up again what it already knows.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { runPipelineAutomation, syncContactPipeline } from "@/lib/ai/pipeline"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"

const TAGS: Row[] = [
  { id: "t-interes", name: "interes_compra" },
  { id: "t-separar", name: "separar_bici" },
  { id: "t-visita", name: "agendar_visita" },
]

const day = (n: number) => new Date(Date.UTC(2026, 11, 1) + n * 86_400_000).toISOString()

/** Records the tables queried, and lets each query take simulated time. */
class TimedSupabase extends FakeSupabase {
  queries: string[] = []
  elapsed = 0
  from(table: string) {
    this.queries.push(table)
    this.elapsed += 100
    return super.from(table)
  }
}

/** `n` hot contacts, contact c-0 tagged first and c-(n-1) last. */
function world(n: number, extra: Record<string, Row[]> = {}) {
  const contacts: Row[] = []
  const tags: Row[] = []
  for (let i = 0; i < n; i++) {
    contacts.push({ id: `c-${i}`, first_name: `Cliente ${i}`, last_name: null })
    tags.push({ contact_id: `c-${i}`, tag_id: "t-interes", applied_at: day(i) })
  }
  return new TimedSupabase({
    crm_tags: TAGS,
    crm_contacts: contacts,
    crm_contact_tags: tags,
    crm_reservations: [],
    crm_interactions: [],
    crm_leads: [],
    ...extra,
  })
}

const leadOwners = (db: FakeSupabase) => db.table("crm_leads").map((l) => l.contact_id as string)

test("the sweep already knows the contact is hot: no tag lookups per contact", async () => {
  const db = world(1)
  await syncContactPipeline(db.client, "c-0", { hot: true })
  assert.deepEqual(
    db.queries.filter((t) => t === "crm_tags" || t === "crm_contact_tags"),
    []
  )
  assert.deepEqual(leadOwners(db), ["c-0"])
})

test("called for one contact (a reservation event), it still checks the tags", async () => {
  const db = world(1)
  await syncContactPipeline(db.client, "c-0")
  assert.ok(db.queries.includes("crm_contact_tags"))
  assert.deepEqual(leadOwners(db), ["c-0"])
})

test("with time to spare every hot contact gets its lead", async () => {
  const db = world(40)
  const result = await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
  assert.deepEqual(result, { created: 40, advanced: 0, processed: 40, total: 40, cut: false })
  assert.equal(new Set(leadOwners(db)).size, 40)
  // Two lookups for the list, none per contact.
  assert.equal(db.queries.filter((t) => t === "crm_tags").length, 1)
  assert.equal(db.queries.filter((t) => t === "crm_contact_tags").length, 1)
})

test("at the deadline it stops, and the ones left out are the oldest", async () => {
  const db = world(30)
  const result = await runPipelineAutomation(db.client, {
    deadline: 2_000, // simulated: each query takes 100 ms
    concurrency: 1,
    now: () => db.elapsed,
  })
  assert.equal(result.cut, true)
  assert.ok(result.processed > 0 && result.processed < 30, `processed ${result.processed}`)
  assert.equal(result.total, 30)
  assert.equal(result.created, result.processed)
  // The newest-tagged contacts (c-29, c-28, …) are the ones synced.
  const newest = Array.from({ length: result.processed }, (_, i) => `c-${29 - i}`)
  assert.deepEqual(leadOwners(db), newest)
})

test("an open lead moves forward; a won lead is never touched", async () => {
  const db = world(2, {
    crm_leads: [
      { id: "l-0", contact_id: "c-0", status: "new", created_at: day(0) },
      { id: "l-1", contact_id: "c-1", status: "won", created_at: day(0) },
    ],
    crm_interactions: [
      { contact_id: "c-0", direction: "outbound", occurred_at: day(1) },
    ],
  })
  const result = await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
  assert.equal(result.advanced, 1)
  assert.equal(db.table("crm_leads").find((l) => l.id === "l-0")?.status, "contacted")
  // c-1's only lead is won, so a new open one is created for the new interest.
  assert.equal(result.created, 1)
  assert.equal(db.table("crm_leads").find((l) => l.id === "l-1")?.status, "won")
})
