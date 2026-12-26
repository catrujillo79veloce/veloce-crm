import { test } from "node:test"
import assert from "node:assert/strict"
import type { SupabaseClient } from "@supabase/supabase-js"
import { getServiceAvailability, isSlotAvailable } from "./availability"
import { AGREED_HOURS } from "./agreed-hours"
import { bogotaDate, weeksFromNow } from "./week"

type Row = Record<string, unknown>

/** Just enough of the client: filters rows by the conditions asked for. */
function fakeDb(tables: Record<string, Row[]>): SupabaseClient {
  const from = (table: string) => {
    let rows = tables[table] ?? []
    const keep = (f: (r: Row) => boolean) => {
      rows = rows.filter(f)
      return q
    }
    const time = (v: unknown) => Date.parse(String(v))
    const q = {
      select: () => q,
      eq: (c: string, v: unknown) => keep((r) => r[c] === v),
      in: (c: string, vs: unknown[]) => keep((r) => vs.includes(r[c])),
      gte: (c: string, v: string) => keep((r) => time(r[c]) >= time(v)),
      gt: (c: string, v: string) => keep((r) => time(r[c]) > time(v)),
      lt: (c: string, v: string) => keep((r) => time(r[c]) < time(v)),
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok),
    }
    return q
  }
  return { from } as unknown as SupabaseClient
}

const service = (id: string, capacity: number, fixed = true) => ({
  id,
  name: id,
  duration_minutes: 60,
  buffer_minutes: 0,
  uses_fixed_slots: fixed,
  capacity_per_slot: capacity,
  is_active: true,
})
// Every day of the week, so the tests do not depend on the date they run.
const windows = (service_id: string, ...hours: [string, string][]) =>
  [0, 1, 2, 3, 4, 5, 6].flatMap((day_of_week) =>
    hours.map(([start_time, end_time]) => ({
      service_id,
      day_of_week,
      start_time,
      end_time,
      is_active: true,
    }))
  )
const day = bogotaDate(new Date(Date.now() + 5 * 86_400_000))
const at = (hhmm: string) => new Date(`${day}T${hhmm}:00-05:00`)
const booking = (service_id: string, from: string, to: string) => ({
  service_id,
  status: "scheduled",
  starts_at: at(from).toISOString(),
  ends_at: at(to).toISOString(),
})

const db = (appointments: Row[] = []) =>
  fakeDb({
    crm_appointment_services: [service("fit", 1), service("taller", 2), service("indoor", 3), service("visita", 1, false)],
    crm_service_windows: [
      ...windows("fit", ["17:00:00", "18:00:00"], ["18:00:00", "19:00:00"]),
      ...windows("taller", ["10:00:00", "19:00:00"]),
      ...windows("indoor", ["05:00:00", "06:00:00"], ["06:00:00", "07:00:00"]),
      ...windows("visita", ["10:00:00", "19:00:00"]),
    ],
    crm_appointments: appointments,
  })
const check = (supabase: SupabaseClient, serviceId: string, hhmm: string, anyTime?: boolean) =>
  isSlotAvailable({ supabase, serviceId, startsAt: at(hhmm), anyTime })
const freeTimes = async (supabase: SupabaseClient, serviceId: string) =>
  (await getServiceAvailability({ supabase, serviceId, fromDate: new Date() }))
    .filter((s) => s.starts_at_local.startsWith(day))
    .map((s) => `${s.starts_at_local.slice(11)} (${s.available_capacity})`)

test("noon is outside the bike fit hours, unless the team agreed it", async () => {
  assert.equal((await check(db(), "fit", "12:00")).available, false)
  const agreed = await check(db(), "fit", "12:00", true)
  assert.equal(agreed.available, true)
  assert.equal(agreed.endsAt?.toISOString(), at("13:00").toISOString())
})

test("an agreed time still cannot take a place that is taken", async () => {
  const taken = db([booking("fit", "12:00", "13:00")])
  assert.equal((await check(taken, "fit", "12:30", true)).available, false)
  assert.equal((await check(taken, "fit", "13:00", true)).available, true)
  assert.equal((await check(taken, "fit", "17:00")).available, true)
  const visit = db([booking("visita", "09:00", "10:00")])
  assert.equal((await check(visit, "visita", "09:30", true)).available, false)
})

test("a booking at an agreed time takes the slots it overlaps", async () => {
  assert.deepEqual(await freeTimes(db(), "fit"), ["17:00 (1)", "18:00 (1)"])
  const half = db([booking("fit", "17:30", "18:30")])
  assert.deepEqual(await freeTimes(half, "fit"), [])
  assert.equal((await check(half, "fit", "17:00")).available, false)
  const noon = db([booking("fit", "12:00", "13:00")])
  assert.deepEqual(await freeTimes(noon, "fit"), ["17:00 (1)", "18:00 (1)"])
})

test("the workshop quota is per day, whatever the hour of each bike", async () => {
  const one = db([booking("taller", "14:00", "15:00")])
  assert.deepEqual(await freeTimes(one, "taller"), ["10:00 (1)"])
  const full = db([booking("taller", "14:00", "15:00"), booking("taller", "10:00", "11:00")])
  assert.deepEqual(await freeTimes(full, "taller"), [])
  assert.equal((await check(full, "taller", "10:00")).available, false)
  assert.equal((await check(full, "taller", "16:00", true)).available, false)
})

test("the workshop quota also counts bikes left outside its hours", async () => {
  const early = db([booking("taller", "08:00", "09:00"), booking("taller", "08:00", "09:00")])
  assert.deepEqual(await freeTimes(early, "taller"), [])
  assert.equal((await check(early, "taller", "10:00")).available, false)
  const full = db([booking("taller", "14:00", "15:00"), booking("taller", "14:00", "15:00")])
  assert.equal((await check(full, "taller", "09:00", true)).available, false)
})

test("back-to-back appointments at agreed times do not clash", async () => {
  const before = db([booking("fit", "16:30", "17:30")])
  assert.equal((await check(before, "fit", "17:30", true)).available, true)
  assert.equal((await check(before, "fit", "17:00", true)).available, false)
  const after = db([booking("fit", "17:15", "18:15")])
  assert.equal((await check(after, "fit", "18:15", true)).available, true)
})

test("two classes in a row are not added together", async () => {
  const classes = db([
    booking("indoor", "05:00", "06:00"),
    booking("indoor", "05:00", "06:00"),
    booking("indoor", "06:00", "07:00"),
  ])
  assert.equal((await check(classes, "indoor", "05:30", true)).available, true)
  assert.deepEqual(await freeTimes(classes, "indoor"), ["05:00 (1)", "06:00 (2)"])
  const full = db(Array.from({ length: 3 }, () => booking("indoor", "05:00", "06:00")))
  assert.equal((await check(full, "indoor", "05:30", true)).available, false)
})

test("the week of an appointment is counted in Colombia time, from Monday", () => {
  const saturday = new Date("2026-12-26T19:00:00Z")
  assert.equal(weeksFromNow("2026-12-29T12:00:00-05:00", saturday), 1)
  assert.equal(weeksFromNow("2026-12-27T20:00:00-05:00", saturday), 0)
  assert.equal(weeksFromNow("2026-12-21T06:00:00-05:00", saturday), 0)
  assert.equal(weeksFromNow("2026-12-20T18:00:00-05:00", saturday), -1)
})

test("the agreed hours say noon, and never offer midnight", () => {
  const label = (v: string) => AGREED_HOURS.find((h) => h.value === v)?.label
  assert.equal(label("12:00"), "12:00 del mediodía")
  assert.equal(label("09:30"), "9:30 de la mañana")
  assert.equal(label("17:00"), "5:00 de la tarde")
  assert.equal(AGREED_HOURS[0].value, "05:00")
  assert.equal(AGREED_HOURS[AGREED_HOURS.length - 1].label, "9:00 de la noche")
  assert.equal(label("00:00"), undefined)
})
