// ---------------------------------------------------------------------------
// Tests for the bot's agenda: dates, the [CITA: ...] marker, slot listing.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  bogotaToday,
  describeLocalDate,
  extractBookingRequest,
  fitsShopHours,
  formatSlotsByDay,
  isSchedulingConversation,
  parseLocalDateTime,
} from "@/lib/ai/agenda"

test("Colombia local time converts to the right UTC instant", () => {
  assert.equal(
    parseLocalDateTime("2026-12-09 10:00")?.toISOString(),
    "2026-12-09T15:00:00.000Z"
  )
  // 8 PM in Colombia is already the next day in UTC.
  assert.equal(
    parseLocalDateTime("2026-12-09 20:30")?.toISOString(),
    "2026-12-10T01:30:00.000Z"
  )
  assert.equal(parseLocalDateTime("manana a las 10"), null)
  assert.equal(parseLocalDateTime("2026-13-09 10:00"), null)
})

test("today is Colombia's date, not UTC's", () => {
  // 9 PM on Dec 6 in Colombia is already Dec 7 in UTC.
  assert.equal(bogotaToday(new Date("2026-12-07T02:00:00Z")), "2026-12-06")
  assert.equal(describeLocalDate("2026-12-07"), "lunes 7 de diciembre")
})

test("a chosen slot is read from the marker and removed from the text", () => {
  const out = extractBookingRequest(
    "Listo Juan, te espero el miercoles a las 10 🙌\n[CITA: bike_fit_retul | 2026-12-09 10:00 | Juan Perez]"
  )
  assert.equal(out.text, "Listo Juan, te espero el miercoles a las 10 🙌")
  assert.deepEqual(out.request, {
    serviceId: "bike_fit_retul",
    localDateTime: "2026-12-09 10:00",
    customerName: "Juan Perez",
  })
  assert.equal(out.malformed, false)
})

test("no marker, no booking", () => {
  const out = extractBookingRequest("Tengo cupo el miercoles a las 10 o a las 11:30.")
  assert.equal(out.request, null)
  assert.equal(out.malformed, false)
})

test("an unknown service or unreadable time is flagged, never booked", () => {
  for (const bad of [
    "[CITA: masajes | 2026-12-09 10:00 | Ana]",
    "[CITA: bike_fit_retul | el miercoles | Ana]",
    "[CITA: ]",
  ]) {
    const out = extractBookingRequest(`Listo!\n${bad}`)
    assert.equal(out.request, null)
    assert.equal(out.malformed, true)
    assert.equal(out.text, "Listo!")
  }
})

test("slots are listed one line per day", () => {
  assert.deepEqual(
    formatSlotsByDay(["2026-12-07T10:00", "2026-12-07T11:30", "2026-12-09T10:00"]),
    [
      "  lunes 7 de diciembre (2026-12-07): 10:00, 11:30",
      "  miercoles 9 de diciembre (2026-12-09): 10:00",
    ]
  )
})

test("the agenda is only loaded for scheduling conversations", () => {
  assert.equal(isSchedulingConversation("quiero agendar un bike fit"), true)
  assert.equal(isSchedulingConversation("¿Puedo pasar el sábado?"), true)
  assert.equal(isSchedulingConversation("precio de la oiz h30"), false)
})

test("closed dates are validated", async () => {
  const { normalizeClosedDates, extractBookingRequest: extract } = await import(
    "@/lib/ai/agenda"
  )
  assert.deepEqual(normalizeClosedDates(["2026-12-08", "8 de diciembre", 5]), [
    "2026-12-08",
  ])
  assert.deepEqual(normalizeClosedDates(null), [])
  // The workshop has two bookable services.
  assert.equal(
    extract("Listo\n[CITA: taller_alistada | 2026-12-09 10:00 | Ana]").request
      ?.serviceId,
    "taller_alistada"
  )
})

test("4-ene: no Indoor classes, everything else at the usual hours", () => {
  const t = (hhmm: string, day = "2027-01-04") => new Date(`${day}T${hhmm}:00-05:00`)
  for (const [from, to] of [["06:00", "07:00"], ["07:00", "08:00"], ["08:00", "09:00"]]) {
    assert.equal(fitsShopHours("indoor_cycling", t(from), t(to)), false)
  }
  assert.equal(fitsShopHours("asesoria_compra", t("10:00"), t("10:30")), true)
  assert.equal(fitsShopHours("bike_fit_retul", t("18:00"), t("19:00")), true)
  assert.equal(fitsShopHours("taller_mantenimiento", t("10:00"), t("19:00")), true)
  const d = "2027-01-05"
  assert.equal(fitsShopHours("indoor_cycling", t("06:00", d), t("07:00", d)), true)
})

test("31-dic: only what fits between 10 and 3 is offered or booked", () => {
  const t = (hhmm: string, day = "2026-12-31") => new Date(`${day}T${hhmm}:00-05:00`)
  assert.equal(fitsShopHours("asesoria_compra", t("10:00"), t("10:30")), true)
  assert.equal(fitsShopHours("asesoria_compra", t("14:30"), t("15:00")), true)
  assert.equal(fitsShopHours("asesoria_compra", t("15:00"), t("15:30")), false)
  assert.equal(fitsShopHours("bike_fit_retul", t("17:00"), t("18:00")), false)
  assert.equal(fitsShopHours("indoor_cycling", t("06:00"), t("07:00")), false)
  // A bike is dropped off from opening time; the window runs to 7 PM.
  assert.equal(fitsShopHours("taller_alistada", t("10:00"), t("19:00")), true)
  // Any other day keeps its hours.
  const d = "2026-12-30"
  assert.equal(fitsShopHours("bike_fit_retul", t("17:00", d), t("18:00", d)), true)
})
