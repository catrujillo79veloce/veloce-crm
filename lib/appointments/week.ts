const DAY_MS = 86_400_000

/** The date in Colombia of an instant, as "YYYY-MM-DD". */
export function bogotaDate(instant: Date): string {
  return new Date(instant.getTime() - 5 * 3_600_000).toISOString().slice(0, 10)
}

/** Monday of the week of a "YYYY-MM-DD" date, in epoch ms. */
function mondayOf(ymd: string): number {
  const day = new Date(`${ymd}T00:00:00Z`)
  return day.getTime() - ((day.getUTCDay() + 6) % 7) * DAY_MS
}

/** How many weeks after the current one an appointment is (0: this week). */
export function weeksFromNow(startsAt: string, now: Date = new Date()): number {
  const diff = mondayOf(bogotaDate(new Date(startsAt))) - mondayOf(bogotaDate(now))
  return Math.round(diff / (7 * DAY_MS))
}
