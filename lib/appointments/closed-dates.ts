// Days the shop does not open (holidays): crm_app_settings.agenda_closed_dates.
// Read by the bot and by the agenda screen, so both agree.

import type { SupabaseClient } from "@supabase/supabase-js"

/**
 * Days the shop opens with other hours, in Colombia time. The bot offers and
 * books nothing outside them; the team can still book any time by hand.
 */
export const SPECIAL_HOURS: Record<string, { open: string; close: string }> = {
  "2026-12-31": { open: "10:00", close: "15:00" },
  // Normal shop hours, but no Indoor classes that morning.
  "2027-01-04": { open: "10:00", close: "19:00" },
}

/**
 * Whether something from startLocal to endLocal ("YYYY-MM-DDTHH:MM") fits in
 * the hours of that day. A normal day always fits. Without an end (a bike
 * dropped off at the workshop) only the start counts.
 */
export function fitsSpecialHours(startLocal: string, endLocal?: string): boolean {
  const hours = SPECIAL_HOURS[startLocal.slice(0, 10)]
  if (!hours) return true
  const start = startLocal.slice(11, 16).padStart(5, "0")
  if (start < hours.open || start >= hours.close) return false
  return !endLocal || endLocal.slice(11, 16) <= hours.close
}

/** Dates the shop is closed (holidays), as "YYYY-MM-DD" in Colombia time. */
export function normalizeClosedDates(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (v): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
  )
}

export async function getClosedDates(supabase: SupabaseClient): Promise<string[]> {
  const { data, error } = await supabase
    .from("crm_app_settings")
    .select("value")
    .eq("key", "agenda_closed_dates")
    .maybeSingle()
  if (error) {
    console.error("[Agenda] Closed-dates lookup failed:", error)
    return []
  }
  return normalizeClosedDates(data?.value)
}
