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
  await syncContactPipeline(db.client, "c-0", { lastHotAt: day(0) })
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

test("an open lead moves forward; a closed one is never touched", async () => {
  const db = world(2, {
    crm_leads: [
      { id: "l-0", contact_id: "c-0", status: "new", created_at: day(0) },
      // c-1 was tagged on day 1; the lead was closed after that.
      { id: "l-1", contact_id: "c-1", status: "won", created_at: day(0), closed_at: day(5) },
    ],
    crm_interactions: [
      { contact_id: "c-0", direction: "outbound", occurred_at: day(1) },
    ],
  })
  const result = await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
  assert.equal(result.advanced, 1)
  assert.equal(db.table("crm_leads").find((l) => l.id === "l-0")?.status, "contacted")
  assert.equal(db.table("crm_leads").find((l) => l.id === "l-1")?.status, "won")
  // Nothing new since c-1's lead was closed: no lead is reopened for it.
  assert.equal(result.created, 0)
  assert.equal(db.table("crm_leads").length, 2)
})

test("a lead marked lost stays lost on the next runs", async () => {
  const db = world(1, {
    crm_leads: [
      { id: "l-0", contact_id: "c-0", status: "lost", created_at: day(0), closed_at: day(3) },
    ],
    crm_interactions: [{ contact_id: "c-0", direction: "outbound", occurred_at: day(1) }],
  })
  for (let run = 0; run < 3; run++) {
    const result = await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
    assert.equal(result.created, 0)
  }
  assert.deepEqual(db.table("crm_leads").map((l) => l.id), ["l-0"])
})

test("after a closed lead, a new hot tag brings one new lead", async () => {
  const db = world(1, {
    crm_leads: [
      { id: "l-0", contact_id: "c-0", status: "lost", created_at: day(-5), closed_at: day(-1) },
    ],
  })
  // c-0's interes_compra tag is from day 0, after the close: back with intent.
  const first = await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
  assert.equal(first.created, 1)
  const second = await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
  assert.equal(second.created, 0)
  const open = db.table("crm_leads").filter((l) => l.status !== "lost")
  assert.equal(open.length, 1)
  assert.equal(open[0].status, "new")
})

test("a completed reservation makes one won lead, not one per run", async () => {
  const db = world(1, {
    crm_reservations: [
      {
        contact_id: "c-0",
        status: "completed",
        total_price_cop: 5_000_000,
        product_name: "Bici",
        created_at: day(1),
      },
    ],
  })
  for (let run = 0; run < 3; run++) {
    await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
  }
  const leads = db.table("crm_leads")
  assert.equal(leads.length, 1)
  assert.equal(leads[0].status, "won")
})

/** A completed reservation (a sale), completed on `completedDay`. */
const sale = (completedDay: number, price = 5_000_000): Row => ({
  contact_id: "c-0",
  status: "completed",
  total_price_cop: price,
  product_name: "Bici vieja",
  created_at: day(completedDay - 1),
  completed_at: day(completedDay),
})

test("a past buyer's new reservation gets a negotiation lead", async () => {
  // Bought on day 2 (lead won that day); reserved another bike on day 5.
  const db = world(1, {
    crm_leads: [{ id: "l-0", contact_id: "c-0", status: "won", created_at: day(0), closed_at: day(2) }],
    crm_reservations: [
      sale(2),
      {
        contact_id: "c-0",
        status: "reserved",
        total_price_cop: 3_000_000,
        product_name: "Bici nueva",
        created_at: day(5),
      },
    ],
  })
  const result = await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
  assert.equal(result.created, 1)
  const lead = db.table("crm_leads").find((l) => l.id !== "l-0")
  assert.equal(lead?.status, "negotiation")
  assert.equal(lead?.estimated_value, 3_000_000)
  assert.match(lead?.title ?? "", /^Bici nueva/)
})

test("a purchase from before a lost lead makes no 'won' lead", async () => {
  // Bought on day 1; a later lead was lost on day 4. Nothing since.
  const db = world(1, {
    crm_leads: [{ id: "l-0", contact_id: "c-0", status: "lost", created_at: day(2), closed_at: day(4) }],
    crm_reservations: [sale(1)],
  })
  for (let run = 0; run < 2; run++) {
    const result = await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
    assert.equal(result.created, 0)
  }
  assert.deepEqual(db.table("crm_leads").map((l) => l.id), ["l-0"])
})

test("a past buyer's new lead is not marked won by the old purchase", async () => {
  // Bought on day 2 (lead won); back with a new interest: open lead on day 6.
  const db = world(1, {
    crm_leads: [
      { id: "l-0", contact_id: "c-0", status: "won", created_at: day(0), closed_at: day(2) },
      { id: "l-1", contact_id: "c-0", status: "new", created_at: day(6) },
    ],
    crm_reservations: [sale(2)],
    crm_interactions: [{ contact_id: "c-0", direction: "outbound", occurred_at: day(6) }],
  })
  await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
  const lead = db.table("crm_leads").find((l) => l.id === "l-1")
  assert.equal(lead?.status, "contacted")
  assert.equal(lead?.closed_at, undefined)
})

test("a sale after a lost lead makes a won lead dated on the sale", async () => {
  const db = world(1, {
    crm_leads: [{ id: "l-0", contact_id: "c-0", status: "lost", created_at: day(1), closed_at: day(2) }],
    crm_reservations: [sale(4)],
  })
  const result = await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
  assert.equal(result.created, 1)
  const won = db.table("crm_leads").find((l) => l.status === "won")
  // Reports count won leads by closed_at: the sale's day, not the run's.
  assert.equal(won?.closed_at, day(4))
  // And the next run leaves it alone.
  await runPipelineAutomation(db.client, { deadline: Date.now() + 60_000 })
  assert.equal(db.table("crm_leads").length, 2)
})

test("a reservation made after a lost lead opens a new one (the event path)", async () => {
  const db = world(1, {
    crm_leads: [
      { id: "l-0", contact_id: "c-0", status: "lost", created_at: day(1), closed_at: day(2) },
    ],
    crm_reservations: [
      {
        contact_id: "c-0",
        status: "reserved",
        total_price_cop: 3_000_000,
        product_name: "Bici",
        created_at: day(4),
      },
    ],
  })
  // Called for one contact when the reservation is created: tags looked up.
  const result = await syncContactPipeline(db.client, "c-0")
  assert.deepEqual(result, { action: "created", status: "negotiation" })
})
