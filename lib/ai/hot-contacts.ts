// ---------------------------------------------------------------------------
// Hot contacts (buying-intent tags) and a time-boxed sweep over them, shared
// by the daily pipeline sync (pipeline.ts) and the follow-up task generator
// (followups.ts), both run by /api/cron/followups.
//
// That cron used to walk the hot contacts one at a time, in whatever order
// the table returned them. Tags are never removed, so the list only grows
// (~350 in Dec 2026, 15-30 more a day); from September on the run hit the
// function's time limit every day at about the same place, the same contacts
// were never reached, and the follow-up tasks and the digest never ran.
// Now the list comes most recently tagged first and a few workers go through
// it, taking no new contact once the step's deadline has passed, so what is
// left out (if anything) is the oldest, and the next steps still get their turn.
// ---------------------------------------------------------------------------

import type { createAdminClient } from "@/lib/supabase/admin"

type AdminClient = ReturnType<typeof createAdminClient>

/** Tags the intent classifier applies when a customer shows buying intent. */
export const HOT_TAGS = ["interes_compra", "separar_bici", "agendar_visita"]

/** PostgREST returns at most this many rows per request. */
const PAGE_SIZE = 1000

/** Contacts worked at the same time by a sweep (~2 queries each in flight). */
export const SWEEP_CONCURRENCY = 6

/**
 * Contacts carrying a hot tag, each once, the most recently tagged first.
 * Read in pages so the list is complete past PostgREST's row limit.
 */
export async function hotContactIds(supabase: AdminClient): Promise<string[]> {
  const { data: tags } = await supabase.from("crm_tags").select("id").in("name", HOT_TAGS)
  const tagIds = (tags ?? []).map((t) => t.id as string)
  if (tagIds.length === 0) return []

  const ids = new Set<string>()
  for (let from = 0; ; from += PAGE_SIZE) {
    // contact_id + tag_id (the primary key) make the order total, so pages
    // neither repeat nor skip rows.
    const { data, error } = await supabase
      .from("crm_contact_tags")
      .select("contact_id")
      .in("tag_id", tagIds)
      .order("applied_at", { ascending: false })
      .order("contact_id", { ascending: true })
      .order("tag_id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1)
    if (error) {
      console.error("[HotContacts] Read failed:", error)
      break
    }
    for (const row of data ?? []) ids.add(row.contact_id as string)
    if (!data || data.length < PAGE_SIZE) break
  }
  return Array.from(ids)
}

export interface SweepOptions {
  /** Epoch ms; no item is started after it (started items finish). */
  deadline: number
  /** Items worked at the same time. Default SWEEP_CONCURRENCY. */
  concurrency?: number
  /** Clock, for tests. Default Date.now. */
  now?: () => number
}

export interface SweepResult {
  /** Items worked to the end (a failed one counts, one given back does not). */
  processed: number
  total: number
  /** True if some items were not worked (deadline, or one returned "stop"). */
  cut: boolean
}

/**
 * Run `work` over `items`, in order, with a few workers at once. A worker
 * takes the next item only while the deadline has not passed and no item
 * returned "stop" (= "not done, and start no more", e.g. a cap was reached).
 * An item that throws is logged and counted; the rest go on.
 */
export async function sweepUntil<T>(
  items: readonly T[],
  work: (item: T) => Promise<void | "stop">,
  opts: SweepOptions
): Promise<SweepResult> {
  const now = opts.now ?? Date.now
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? SWEEP_CONCURRENCY))
  let next = 0
  let processed = 0
  let stopped = false

  const worker = async () => {
    while (!stopped && next < items.length && now() < opts.deadline) {
      const item = items[next++]
      try {
        if ((await work(item)) === "stop") {
          stopped = true
          continue
        }
      } catch (err) {
        console.error("[HotContacts] Item failed:", err)
      }
      processed++
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  return { processed, total: items.length, cut: processed < items.length }
}
