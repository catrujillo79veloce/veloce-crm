// ---------------------------------------------------------------------------
// Tests for the follow-up tasks (step 1 of /api/cron/followups): who gets a
// task, that one run never creates more than its cap (the first run after
// months of not running finds ~120 at once), that the newest-tagged go first,
// and that the step stops at its deadline so the digest still runs.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { generateFollowups } from "@/lib/ai/followups"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"

const NOW = Date.now()
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString()
const LATER = NOW + 60_000

/** Each query takes simulated time, for the deadline test. */
class TimedSupabase extends FakeSupabase {
  elapsed = 0
  from(table: string) {
    this.elapsed += 100
    return super.from(table)
  }
}

/**
 * `n` hot contacts, c-0 tagged first and c-(n-1) last, each quiet for
 * `quietDays` (default 5: inside the 2–21 day follow-up window).
 */
function world(n: number, quietDays = 5, extra: Record<string, Row[]> = {}) {
  const contacts: Row[] = []
  const tags: Row[] = []
  const messages: Row[] = []
  for (let i = 0; i < n; i++) {
    contacts.push({ id: `c-${i}`, first_name: `Cliente ${i}`, last_name: null })
    tags.push({ contact_id: `c-${i}`, tag_id: "t-interes", applied_at: daysAgo(60 - i) })
    messages.push({ contact_id: `c-${i}`, direction: "inbound", occurred_at: daysAgo(quietDays) })
  }
  return new TimedSupabase({
    crm_app_settings: [],
    crm_tags: [{ id: "t-interes", name: "interes_compra" }],
    crm_contacts: contacts,
    crm_contact_tags: tags,
    crm_interactions: messages,
    crm_reservations: [],
    crm_tasks: [],
    ...extra,
  })
}

const taskOwners = (db: FakeSupabase) =>
  db.table("crm_tasks").map((t) => t.contact_id as string)

test("a quiet hot contact gets one follow-up task", async () => {
  const db = world(1)
  const result = await generateFollowups(db.client, { deadline: LATER })
  assert.equal(result.created, 1)
  const [task] = db.table("crm_tasks")
  assert.equal(task.contact_id, "c-0")
  assert.equal(task.task_type, "followup")
  assert.equal(task.source, "auto")
  assert.equal(task.status, "pending")
  assert.equal(task.title, "Seguir cliente interesado: Cliente 0")
})

test("no task while still talking, once it went cold, or when one is already pending", async () => {
  const fresh = world(1, 1)
  const cold = world(1, 30)
  const pending = world(1, 5, {
    crm_tasks: [{ id: "t", contact_id: "c-0", task_type: "followup", status: "pending" }],
  })
  const reserved = world(1, 5, {
    crm_reservations: [{ id: "r", contact_id: "c-0", status: "reserved" }],
  })
  for (const db of [fresh, cold, pending, reserved]) {
    const result = await generateFollowups(db.client, { deadline: LATER })
    assert.equal(result.created, 0)
    assert.equal(result.skipped, 1)
  }
  assert.equal(pending.table("crm_tasks").length, 1)
})

test("one run creates at most maxCreate tasks, even with workers side by side", async () => {
  const db = world(30)
  const result = await generateFollowups(db.client, { deadline: LATER, maxCreate: 5 })
  assert.equal(result.created, 5)
  assert.equal(db.table("crm_tasks").length, 5)
  assert.equal(result.capped, true)
  assert.equal(result.cut, true)
  assert.equal(result.total, 30)
  assert.ok(result.processed < 30)
})

test("without maxCreate a run stops at 15 tasks", async () => {
  const db = world(40)
  const result = await generateFollowups(db.client, { deadline: LATER })
  assert.equal(result.created, 15)
  assert.equal(db.table("crm_tasks").length, 15)
})

test("under the cap, the most recently tagged contacts get their task first", async () => {
  const db = world(10)
  await generateFollowups(db.client, { deadline: LATER, maxCreate: 3, concurrency: 1 })
  assert.deepEqual(taskOwners(db), ["c-9", "c-8", "c-7"])
  // The next day's run picks up where this one stopped.
  await generateFollowups(db.client, { deadline: LATER, maxCreate: 3, concurrency: 1 })
  assert.deepEqual(taskOwners(db), ["c-9", "c-8", "c-7", "c-6", "c-5", "c-4"])
})

test("at the deadline it stops checking contacts, so the digest still has time", async () => {
  const db = world(30)
  const result = await generateFollowups(db.client, {
    deadline: 3_000, // simulated: each query takes 100 ms
    maxCreate: 100,
    concurrency: 1,
    now: () => db.elapsed,
  })
  assert.equal(result.cut, true)
  assert.equal(result.capped, false)
  assert.ok(result.processed > 0 && result.processed < 30, `processed ${result.processed}`)
  assert.equal(result.created, result.processed)
  const newest = Array.from({ length: result.processed }, (_, i) => `c-${29 - i}`)
  assert.deepEqual(taskOwners(db), newest)
})

test("switched off in settings: nothing is created", async () => {
  const db = world(3, 5, {
    crm_app_settings: [{ key: "followup_auto_create", value: false }],
  })
  const result = await generateFollowups(db.client, { deadline: LATER })
  assert.equal(result.created, 0)
  assert.equal(db.table("crm_tasks").length, 0)
})
