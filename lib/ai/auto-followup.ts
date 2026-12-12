// ---------------------------------------------------------------------------
// Automatic follow-up messages.
//
// A customer asks, the bot answers, and the customer goes quiet. Nobody wrote
// again, so the sale was left to chance. This job sends ONE follow-up, written
// by the bot from that conversation, while the messaging window is still open.
//
// Timing. WhatsApp, Instagram and Messenger only allow free-form messages
// within 24 hours of the customer's last message. The job runs twice a day
// (morning and evening, Colombia time) and each run picks customers whose
// last message is between MIN_HOURS and MAX_HOURS old. The two runs are 9 and
// 15 hours apart and the window is 15 hours wide, so every customer is covered
// exactly once before their 24 hours run out.
//
// It stays out of the way when:
//   - the customer wrote last (nothing to follow up — the bot owes a reply)
//   - a person on the team wrote last, or took the conversation over
//   - the bot is paused (globally or for that contact)
//   - that customer already got a follow-up in the last FOLLOWUP_COOLDOWN_DAYS
//   - the bot itself judges there is nothing to add (they said goodbye,
//     already bought, are waiting on an asesor...)
//
// Turn it off without a deploy: crm_app_settings key
// "followup_messages_enabled" = false.
// ---------------------------------------------------------------------------

import { HISTORY_COLUMNS, toConversationHistory } from "@/lib/ai/build-ai-input"
import { extractBookingRequest } from "@/lib/ai/agenda"
import { extractAdvisorRequest, isAdminPhone } from "@/lib/ai/escalation"
import { formatReplyForChannel } from "@/lib/ai/format-reply"
import { extractPhotoRequest } from "@/lib/ai/product-photo"
import { shouldAIReply } from "@/lib/ai/should-reply"
import { generateFollowupMessage, NO_FOLLOWUP } from "@/lib/ai/veloce-agent"
import { sendFacebookMessage } from "@/lib/integrations/facebook"
import { sendInstagramMessage } from "@/lib/integrations/instagram"
import { sendWhatsAppMessage } from "@/lib/integrations/whatsapp"
import type { createAdminClient } from "@/lib/supabase/admin"
import { resolveWhatsAppRoute } from "@/lib/whatsapp/customer-route"

type AdminClient = ReturnType<typeof createAdminClient>

export const MIN_HOURS = 8
export const MAX_HOURS = 23
const FOLLOWUP_COOLDOWN_DAYS = 7
/** Upper bound per run, so one run can never blast a backlog. */
const MAX_PER_RUN = 20
const CONCURRENCY = 4
/** Stop starting new work after this long (the route has 60 s). */
const TIME_BUDGET_MS = 40_000

const CHANNELS = {
  whatsapp_message: "whatsapp",
  instagram_message: "instagram",
  facebook_message: "messenger",
} as const
type InteractionType = keyof typeof CHANNELS

interface ThreadRow {
  direction: string
  body: string | null
  occurred_at: string
  team_member_id?: string | null
  channel_metadata?: unknown
}

export type FollowupDecision =
  | { send: true }
  | { send: false; reason: string }

function meta(row: ThreadRow): Record<string, unknown> {
  return row.channel_metadata && typeof row.channel_metadata === "object"
    ? (row.channel_metadata as Record<string, unknown>)
    : {}
}

/**
 * Decide, from a thread (newest first), whether it is due a follow-up.
 * Pure — the time and the rows are passed in — so it can be tested.
 */
export function decideFollowup(thread: ThreadRow[], now: Date): FollowupDecision {
  const newest = thread[0]
  if (!newest) return { send: false, reason: "empty_thread" }
  if (newest.direction !== "outbound") {
    return { send: false, reason: "customer_wrote_last" }
  }

  const newestMeta = meta(newest)
  if (newestMeta.followup === true) {
    return { send: false, reason: "already_followed_up" }
  }
  // Only follow up on the bot's own answer. If a person wrote last — from the
  // CRM inbox or by replying to an alert — they are handling it.
  if (newestMeta.ai_generated !== true || newest.team_member_id) {
    return { send: false, reason: "human_wrote_last" }
  }

  const lastInbound = thread.find((r) => r.direction === "inbound")
  if (!lastInbound) return { send: false, reason: "no_customer_message" }

  const ageHours =
    (now.getTime() - new Date(lastInbound.occurred_at).getTime()) / 3_600_000
  if (ageHours < MIN_HOURS) return { send: false, reason: "too_soon" }
  if (ageHours > MAX_HOURS) return { send: false, reason: "window_closed" }

  return { send: true }
}

export interface FollowupRunResult {
  enabled: boolean
  considered: number
  sent: number
  skipped: Record<string, number>
}

export async function runAutoFollowups(
  supabase: AdminClient,
  now: Date = new Date()
): Promise<FollowupRunResult> {
  const result: FollowupRunResult = {
    enabled: true,
    considered: 0,
    sent: 0,
    skipped: {},
  }
  const skip = (reason: string) => {
    result.skipped[reason] = (result.skipped[reason] ?? 0) + 1
  }

  // --- Off switch ---
  const { data: setting } = await supabase
    .from("crm_app_settings")
    .select("value")
    .eq("key", "followup_messages_enabled")
    .maybeSingle()
  if (setting?.value === false) {
    result.enabled = false
    return result
  }

  // --- Candidates: customers whose message falls in the window ---
  const from = new Date(now.getTime() - MAX_HOURS * 3_600_000).toISOString()
  const to = new Date(now.getTime() - MIN_HOURS * 3_600_000).toISOString()
  const { data: inbound, error } = await supabase
    .from("crm_interactions")
    .select("contact_id, type")
    .eq("direction", "inbound")
    .in("type", Object.keys(CHANNELS))
    .gte("occurred_at", from)
    .lte("occurred_at", to)
    // Oldest first: those are the customers whose 24 hours run out soonest,
    // so they must not be the ones a per-run limit leaves out.
    .order("occurred_at", { ascending: true })
    .limit(500)

  if (error) {
    console.error("[AutoFollowup] Candidate query failed:", error)
    return result
  }

  const seen = new Set<string>()
  const candidates: { contactId: string; type: InteractionType }[] = []
  for (const row of inbound ?? []) {
    const key = `${row.contact_id}:${row.type}`
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push({
      contactId: row.contact_id as string,
      type: row.type as InteractionType,
    })
  }
  result.considered = candidates.length

  const startedAt = Date.now()
  const cooldownFrom = new Date(
    now.getTime() - FOLLOWUP_COOLDOWN_DAYS * 24 * 3_600_000
  ).toISOString()

  async function handle(candidate: { contactId: string; type: InteractionType }) {
    const { contactId, type } = candidate
    const channel = CHANNELS[type]

    const { data: thread } = await supabase
      .from("crm_interactions")
      .select(`${HISTORY_COLUMNS}, occurred_at, team_member_id`)
      .eq("contact_id", contactId)
      .eq("type", type)
      .order("occurred_at", { ascending: false })
      .limit(12)

    const rows = (thread ?? []) as unknown as (ThreadRow & {
      direction: string
      body: string | null
    })[]
    const decision = decideFollowup(rows, now)
    if (!decision.send) return skip(decision.reason)

    // One follow-up per customer per cooldown, across the whole thread.
    const { data: recentFollowups } = await supabase
      .from("crm_interactions")
      .select("id")
      .eq("contact_id", contactId)
      .eq("direction", "outbound")
      .gte("occurred_at", cooldownFrom)
      .eq("channel_metadata->>followup", "true")
      .limit(1)
    if (recentFollowups && recentFollowups.length > 0) return skip("cooldown")

    const gate = await shouldAIReply(supabase, contactId)
    if (!gate.ok) return skip(gate.reason ?? "ai_paused")

    const { data: contact } = await supabase
      .from("crm_contacts")
      .select("whatsapp_phone, instagram_id, facebook_id")
      .eq("id", contactId)
      .maybeSingle()
    const recipient =
      channel === "whatsapp"
        ? contact?.whatsapp_phone
        : channel === "instagram"
          ? contact?.instagram_id
          : contact?.facebook_id
    if (!recipient) return skip("no_recipient")
    if (channel === "whatsapp" && (await isAdminPhone(String(recipient)))) {
      return skip("operator")
    }

    // WhatsApp: write from the number the customer is talking to (the 305 or
    // the old one). The other number has no window with them, so its message
    // would be accepted and then never delivered.
    const route =
      channel === "whatsapp"
        ? await resolveWhatsAppRoute(
            supabase,
            { id: contactId, whatsapp_phone: String(recipient) },
            now
          )
        : null
    if (route && !route.windowOpen) return skip("window_closed")

    const draft = await generateFollowupMessage(toConversationHistory(rows))
    if (!draft) return skip("ai_failed")
    if (draft.includes(NO_FOLLOWUP)) return skip("nothing_to_add")

    // A follow-up is text only: strip any marker the model added anyway.
    const withoutMarkers = extractBookingRequest(
      extractPhotoRequest(extractAdvisorRequest(draft).text).text
    ).text
    const text = formatReplyForChannel(withoutMarkers, channel)
    if (!text) return skip("empty")

    const sent =
      route
        ? await sendWhatsAppMessage(String(recipient), text, { provider: route.provider })
        : channel === "instagram"
          ? await sendInstagramMessage(String(recipient), text)
          : await sendFacebookMessage(String(recipient), text)
    if (!sent.ok) {
      console.error(`[AutoFollowup] Send failed for ${contactId}:`, sent.error)
      return skip("send_failed")
    }

    // The saved row is what stops the next run from writing to this customer
    // again, so a failed save is retried once and logged loudly.
    const row = {
      contact_id: contactId,
      type,
      direction: "outbound",
      body: text,
      channel_metadata: {
        ai_generated: true,
        followup: true,
        ...(route ? { provider: route.provider } : {}),
      },
      occurred_at: new Date().toISOString(),
    }
    let { error: saveError } = await supabase.from("crm_interactions").insert(row)
    if (saveError) {
      ;({ error: saveError } = await supabase.from("crm_interactions").insert(row))
    }
    if (saveError) {
      console.error(
        `[AutoFollowup] SENT BUT NOT SAVED for ${contactId} — may repeat:`,
        saveError
      )
    }
    result.sent++
  }

  for (let i = 0; i < candidates.length; i += CONCURRENCY) {
    if (result.sent >= MAX_PER_RUN) {
      skip("run_limit")
      break
    }
    if (Date.now() - startedAt > TIME_BUDGET_MS) {
      skip("time_budget")
      break
    }
    await Promise.all(
      candidates.slice(i, i + CONCURRENCY).map((c) =>
        handle(c).catch((e) => {
          console.error("[AutoFollowup] Failed for", c.contactId, e)
          skip("error")
        })
      )
    )
  }

  console.log("[AutoFollowup]", JSON.stringify(result))
  return result
}
