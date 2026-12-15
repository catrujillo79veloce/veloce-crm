// ---------------------------------------------------------------------------
// Tests for the follow-up tasks (step 1 of /api/cron/followups): who gets a
// task, that one run never creates more than its cap (the first run after
// months of not running finds ~120 at once), that the newest-tagged go first,
// and that the step stops at its deadline so the digest still runs.
//
// The fake crm_tasks refuses what the real one does: rows without title,
// assigned_to or created_by (NOT NULL, no default; 23502).
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { generateFollowups } from "@/lib/ai/followups"
import { FakeSupabase, type FakeOptions, type Row } from "@/lib/test-support/fake-supabase"

const NOW = Date.now()
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString()
const LATER = NOW + 60_000

/** crm_tasks as in production: NOT NULL columns (no unique index). */
const TASK_RULES: FakeOptions = {
  notNull: { crm_tasks: ["title", "assigned_to", "created_by"] },
}

/** Production's team today: one active admin. Others to check the choice. */
const TEAM: Row[] = [
  { id: "m-rep", role: "sales_rep", is_active: true, created_at: daysAgo(400) },
  { id: "m-old-admin", role: "admin", is_active: false, created_at: daysAgo(300) },
  { id: "m-admin", role: "admin", is_active: true, created_at: daysAgo(200) },
]

/** Runs `fn` with console.error and console.warn captured. */
async function quietly<T>(fn: () => Promise<T>): Promise<{ value: T; errors: unknown[][] }> {
  const errors: unknown[][] = []
  const { error, warn } = console
  console.error = (...args: unknown[]) => void errors.push(args)
  console.warn = () => {}
  try {
    return { value: await fn(), errors }
  } finally {
    console.error = error
    console.warn = warn
  }
}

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
function world(
  n: number,
  quietDays = 5,
  extra: Record<string, Row[]> = {},
  options: FakeOptions = TASK_RULES
) {
  const contacts: Row[] = []
  const tags: Row[] = []
  const messages: Row[] = []
  for (let i = 0; i < n; i++) {
    contacts.push({ id: `c-${i}`, first_name: `Cliente ${i}`, last_name: null })
    tags.push({ contact_id: `c-${i}`, tag_id: "t-interes", applied_at: daysAgo(60 - i) })
    messages.push({ contact_id: `c-${i}`, direction: "inbound", occurred_at: daysAgo(quietDays) })
  }
  return new TimedSupabase(
    {
      crm_app_settings: [],
      crm_team_members: TEAM,
      crm_tags: [{ id: "t-interes", name: "interes_compra" }],
      crm_contacts: contacts,
      crm_contact_tags: tags,
      crm_interactions: messages,
      crm_reservations: [],
      crm_tasks: [],
      ...extra,
    },
    options
  )
}

const taskOwners = (db: FakeSupabase) =>
  db.table("crm_tasks").map((t) => t.contact_id as string)

test("a quiet hot contact gets one follow-up task, owned by the active admin", async () => {
  const db = world(1)
  const result = await generateFollowups(db.client, { deadline: LATER })
  assert.equal(result.created, 1)
  assert.equal(result.error, undefined)
  const [task] = db.table("crm_tasks")
  assert.equal(task.contact_id, "c-0")
  assert.equal(task.task_type, "followup")
  assert.equal(task.source, "auto")
  assert.equal(task.status, "pending")
  assert.equal(task.priority, "high")
  assert.equal(task.title, "Seguir cliente interesado: Cliente 0")
  // Required in production (uuid NOT NULL, FK to crm_team_members).
  assert.equal(task.assigned_to, "m-admin")
  assert.equal(task.created_by, "m-admin")
})

test("with no admin, the tasks go to another active member", async () => {
  const db = world(1, 5, {
    crm_team_members: [
      { id: "m-rep", role: "sales_rep", is_active: true, created_at: daysAgo(10) },
      { id: "m-manager", role: "manager", is_active: true, created_at: daysAgo(5) },
    ],
  })
  await generateFollowups(db.client, { deadline: LATER })
  assert.equal(db.table("crm_tasks")[0].assigned_to, "m-manager")
})

test("no active team member: no task is attempted, and the log says why", async () => {
  const db = world(5, 5, {
    crm_team_members: [{ id: "m-old-admin", role: "admin", is_active: false }],
  })
  const { value: result, errors } = await quietly(() =>
    generateFollowups(db.client, { deadline: LATER })
  )
  assert.equal(result.created, 0)
  assert.equal(result.processed, 0)
  assert.match(result.error ?? "", /no active team member/)
  assert.equal(db.table("crm_tasks").length, 0)
  assert.equal(errors.length, 1, "one log line, not one per contact")
})

test("an insert the database refuses stops the sweep instead of failing ~120 times", async () => {
  // A required column the code does not send: every insert would fail alike.
  const db = world(30, 5, {}, { notNull: { crm_tasks: ["lead_id"] } })
  const { value: result, errors } = await quietly(() =>
    generateFollowups(db.client, { deadline: LATER, maxCreate: 100 })
  )
  assert.equal(result.created, 0)
  assert.match(result.error ?? "", /23502/)
  assert.equal(result.cut, true)
  assert.ok(result.processed < 30, `processed ${result.processed}`)
  assert.equal(errors.length, 1, "logged once")
})

test("a passing connection failure on one insert skips that contact, not the whole sweep", async () => {
  // PGRST003: PostgREST timed out waiting for a free database connection.
  const db = world(30)
  const realFrom = db.from.bind(db)
  let failed = false
  db.from = (table: string) => {
    const query = realFrom(table)
    if (table !== "crm_tasks" || failed) return query
    const realInsert = query.insert.bind(query)
    query.insert = ((row: Row) => {
      if (failed) return realInsert(row)
      failed = true
      return Promise.resolve({ data: null, error: { code: "PGRST003", message: "Timed out acquiring connection" } })
    }) as typeof query.insert
    return query
  }
  const { value: result, errors } = await quietly(() =>
    generateFollowups(db.client, { deadline: LATER })
  )
  assert.equal(failed, true)
  assert.equal(result.error, undefined)
  assert.equal(result.created, 15, "the cap is still reached")
  assert.equal(errors.length, 1)
})

test("a task someone cancelled or completed is not made again until the customer writes", async () => {
  for (const closedAs of ["cancelled", "completed"]) {
    const db = world(1)
    assert.equal((await generateFollowups(db.client, { deadline: LATER })).created, 1)
    const [task] = db.table("crm_tasks")
    task.status = closedAs
    // Closing a task leaves no interaction: the customer is still quiet,
    // inside the 2–21 day window, on the next days' runs.
    for (let run = 0; run < 3; run++) {
      const result = await generateFollowups(db.client, { deadline: LATER })
      assert.equal(result.created, 0, `${closedAs}, run ${run}`)
      assert.equal(result.skipped, 1)
    }
    assert.equal(db.table("crm_tasks").length, 1, closedAs)

    // Days later: the task was made 8 days ago, the customer wrote 3 days
    // ago and went quiet again. That quiet spell gets its own follow-up.
    task.created_at = daysAgo(8)
    db.table("crm_interactions").push({
      contact_id: "c-0",
      direction: "inbound",
      occurred_at: daysAgo(3),
    })
    assert.equal((await generateFollowups(db.client, { deadline: LATER })).created, 1, closedAs)
    assert.equal(db.table("crm_tasks").length, 2, closedAs)
  }
})

test("a message from the shop does not bring back a closed task nor revive a cold customer", async () => {
  // (A) Task made 4 days ago and cancelled; the shop wrote after it, 3 days
  // ago, and got no answer.
  const a = world(1)
  assert.equal((await generateFollowups(a.client, { deadline: LATER })).created, 1)
  const [task] = a.table("crm_tasks")
  task.status = "cancelled"
  task.created_at = daysAgo(4)
  a.table("crm_interactions").push({ contact_id: "c-0", direction: "outbound", occurred_at: daysAgo(3) })
  assert.equal((await generateFollowups(a.client, { deadline: LATER })).created, 0)
  assert.equal(a.table("crm_tasks").length, 1)

  // (B) Customer quiet for 120 days gets a campaign 3 days ago.
  const b = world(1, 120)
  b.table("crm_interactions").push({ contact_id: "c-0", direction: "outbound", occurred_at: daysAgo(3) })
  assert.equal((await generateFollowups(b.client, { deadline: LATER })).created, 0)

  // (C) The shop wrote yesterday: still talking, wait.
  const c = world(1)
  c.table("crm_interactions").push({ contact_id: "c-0", direction: "outbound", occurred_at: daysAgo(1) })
  assert.equal((await generateFollowups(c.client, { deadline: LATER })).created, 0)
})

test("an open task from before the customer's last message still counts", async () => {
  const db = world(1, 5, {
    crm_tasks: [
      {
        id: "t",
        contact_id: "c-0",
        task_type: "followup",
        status: "in_progress",
        created_at: daysAgo(9),
      },
    ],
  })
  const result = await generateFollowups(db.client, { deadline: LATER })
  assert.equal(result.created, 0)
  assert.equal(db.table("crm_tasks").length, 1)
})

test("no task for a contact not to be contacted, merged, or whose leads are all closed", async () => {
  const cases: [string, Record<string, Row[]>][] = [
    ["do_not_contact", { crm_contacts: [{ id: "c-0", first_name: "Ana", status: "do_not_contact" }] }],
    ["merged", { crm_contacts: [{ id: "c-0", first_name: "Ana", status: "merged" }] }],
    ["gone", { crm_contacts: [] }],
    [
      "won and lost",
      {
        crm_leads: [
          { id: "l-1", contact_id: "c-0", status: "won" },
          { id: "l-2", contact_id: "c-0", status: "lost" },
        ],
      },
    ],
  ]
  for (const [label, extra] of cases) {
    const db = world(1, 5, extra)
    const result = await generateFollowups(db.client, { deadline: LATER })
    assert.equal(result.created, 0, label)
    assert.equal(result.skipped, 1, label)
    assert.equal(db.table("crm_tasks").length, 0, label)
  }
})

test("an open lead next to closed ones still gets its follow-up", async () => {
  const db = world(1, 5, {
    crm_contacts: [{ id: "c-0", first_name: "Ana", last_name: null, status: "active" }],
    crm_leads: [
      { id: "l-1", contact_id: "c-0", status: "lost" },
      { id: "l-2", contact_id: "c-0", status: "contacted" },
    ],
  })
  const result = await generateFollowups(db.client, { deadline: LATER })
  assert.equal(result.created, 1)
  assert.equal(db.table("crm_tasks")[0].title, "Seguir cliente interesado: Ana")
})

test("a read that fails skips the contact instead of guessing", async () => {
  const db = world(1)
  const realFrom = db.from.bind(db)
  db.from = (table: string) => {
    const query = realFrom(table)
    if (table !== "crm_leads") return query
    // The leads read answers with an error.
    return {
      select: () => ({
        eq: () => Promise.resolve({ data: null, error: { message: "timeout" } }),
      }),
    } as unknown as typeof query
  }
  const { value: result, errors } = await quietly(() =>
    generateFollowups(db.client, { deadline: LATER })
  )
  assert.equal(result.created, 0)
  assert.equal(result.skipped, 1)
  assert.equal(errors.length, 1)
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
