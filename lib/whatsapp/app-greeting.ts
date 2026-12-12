// ---------------------------------------------------------------------------
// Let the bot see the WhatsApp Business app's greeting before it answers.
//
// When a new customer writes to the shop number, the app on the shop phone
// sends its greeting by itself 2–6 s later, and that greeting reaches the CRM
// a few seconds after the customer's message (lib/whatsapp/process-echo.ts).
// The bot read the history before it got there about half the time, so it
// greeted the customer a second time and repeated what the greeting had just
// said. At the start of a conversation, and only while the app is sending
// automatic messages at all, the bot now waits a few seconds for it.
// ---------------------------------------------------------------------------

import type { HistoryRow } from "@/lib/ai/build-ai-input"
import type { createAdminClient } from "@/lib/supabase/admin"
import { OPENING_GRACE_SECONDS, OPENING_LOOKBACK_HOURS } from "@/lib/whatsapp/echo-kind"

type AdminClient = ReturnType<typeof createAdminClient>

/** At most 8 s, checked every 2 s. */
export const GREETING_WAITS_MS = [2000, 2000, 2000, 2000]
/** "The app sends automatic messages" = it sent one in this window. */
export const AUTOMATIC_MESSAGES_RECENT_HOURS = 48

/**
 * Nothing in the history yet but the customer's first message(s): no reply of
 * any kind (the greeting would be one) and no message of theirs older than a
 * burst. Rows newest first, as the history query returns them.
 */
export function awaitingAppGreeting(
  rows: HistoryRow[],
  current: { messageId: string; occurredAt: string }
): boolean {
  const currentMs = Date.parse(current.occurredAt)
  if (Number.isNaN(currentMs)) return false
  const since = currentMs - OPENING_LOOKBACK_HOURS * 3_600_000
  const burstStart = currentMs - OPENING_GRACE_SECONDS * 1000
  return !rows.some((row) => {
    if (row.channel_message_id === current.messageId) return false
    const at = row.occurred_at ? Date.parse(row.occurred_at) : NaN
    if (Number.isNaN(at)) return true // unknown time: assume a running chat
    if (at <= since) return false
    return row.direction !== "inbound" || at < burstStart
  })
}

/** Whether the app has sent any automatic message lately. */
async function appSendsAutomaticMessages(
  supabase: AdminClient,
  now: Date
): Promise<boolean> {
  const { data, error } = await supabase
    .from("crm_interactions")
    .select("id")
    .eq("type", "whatsapp_message")
    .eq("direction", "outbound")
    .eq("channel_metadata->>automated", "true")
    .gt(
      "occurred_at",
      new Date(now.getTime() - AUTOMATIC_MESSAGES_RECENT_HOURS * 3_600_000).toISOString()
    )
    .limit(1)
  return !error && !!data && data.length > 0
}

/**
 * The history to answer with: `rows` as they are, or, at the start of a
 * conversation while the app sends greetings, read again once the greeting is
 * in (or after GREETING_WAITS_MS, whichever comes first).
 */
export async function historyWithAppGreeting(
  supabase: AdminClient,
  opts: {
    rows: HistoryRow[]
    current: { messageId: string; occurredAt: string }
    readHistory: () => Promise<HistoryRow[]>
    sleep?: (ms: number) => Promise<void>
    now?: Date
  }
): Promise<HistoryRow[]> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  if (!awaitingAppGreeting(opts.rows, opts.current)) return opts.rows
  if (!(await appSendsAutomaticMessages(supabase, opts.now ?? new Date()))) return opts.rows

  let rows = opts.rows
  for (const ms of GREETING_WAITS_MS) {
    await sleep(ms)
    rows = await opts.readHistory()
    if (!awaitingAppGreeting(rows, opts.current)) break
  }
  return rows
}
