// Days the shop does not open (holidays): crm_app_settings.agenda_closed_dates.
// Read by the bot and by the agenda screen, so both agree.

import type { SupabaseClient } from "@supabase/supabase-js"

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
