// ---------------------------------------------------------------------------
// Pipeline automation.
//
// Keeps each contact's lead in sync with reality, with no manual dragging:
//   - Creates a lead when a contact shows buying intent (hot tag) or puts
//     down a reservation.
//   - Advances the lead stage based on signals (never moves it backward, never
//     touches a won/lost lead):
//       outbound reply      → contacted
//       active reservation  → negotiation
//       completed reservation / closed-won deal → won
//   - Only what happened after the contact's last closed lead counts: a
//     reservation made (or, for a completed one, completed) before that close
//     belongs to a deal already closed. So once every lead is closed, a new
//     lead comes only from a hot tag or a reservation from after the close,
//     and an old purchase neither marks a new lead 'won' nor hides a new
//     reservation. Until Dec 2026 a lost lead came back the next day, a
//     completed reservation made a new 'won' lead daily (dated that day), and
//     a past buyer's new reservation never got a lead.
//
// Runs per-contact on key events (e.g. reservation created) and as a daily
// batch sweep over hot contacts (newest first, time-boxed: see hot-contacts.ts).
// ---------------------------------------------------------------------------

import { topOfStage } from "@/lib/leads/position"
import type { createAdminClient } from "@/lib/supabase/admin"
import {
  hotContacts,
  lastHotTagAt,
  sweepUntil,
  type SweepOptions,
} from "@/lib/ai/hot-contacts"

type AdminClient = ReturnType<typeof createAdminClient>

type LeadStatus =
  | "new"
  | "contacted"
  | "qualified"
  | "proposal"
  | "negotiation"
  | "won"
  | "lost"

const STATUS_ORDER: Record<LeadStatus, number> = {
  new: 0,
  contacted: 1,
  qualified: 2,
  proposal: 3,
  negotiation: 4,
  won: 5,
  lost: 5,
}

interface SyncResult {
  action: "none" | "created" | "advanced"
  status?: LeadStatus
}

interface LeadRow {
  id: string
  status: LeadStatus
  estimated_value: number | null
  closed_at: string | null
  updated_at: string | null
  created_at: string | null
}

interface ReservationRow {
  status: string
  total_price_cop: number | null
  product_name: string | null
  created_at: string | null
  completed_at: string | null
  updated_at: string | null
}

const isClosed = (status: LeadStatus) => status === "won" || status === "lost"

/** When a lead was closed (epoch ms; NaN if unreadable). */
const closeTime = (l: LeadRow) => Date.parse(l.closed_at ?? l.updated_at ?? l.created_at ?? "")

/**
 * When a reservation became news (epoch ms): a completed one when it was
 * completed (completed_at, set by PATCH /api/reservations/[id]; else its
 * last edit), any other when it was made.
 */
const reservationTime = (r: ReservationRow) =>
  Date.parse(
    (r.status === "completed" ? (r.completed_at ?? r.updated_at) : null) ?? r.created_at ?? ""
  )

/**
 * Evaluate a single contact and create/advance their lead accordingly.
 * `opts.lastHotAt`: when the contact last got a hot tag (null: not hot), when
 * the caller already knows (the daily sweep does); saves two queries.
 */
export async function syncContactPipeline(
  supabase: AdminClient,
  contactId: string,
  opts: { lastHotAt?: string | null } = {}
): Promise<SyncResult> {
  // --- Gather signals ---
  const [reservations, lastOutbound, lastHotAt, leads, contact] =
    await Promise.all([
      supabase
        .from("crm_reservations")
        .select("status, total_price_cop, product_name, created_at, completed_at, updated_at")
        .eq("contact_id", contactId),
      supabase
        .from("crm_interactions")
        .select("id")
        .eq("contact_id", contactId)
        .eq("direction", "outbound")
        .limit(1),
      opts.lastHotAt === undefined ? lastHotTagAt(supabase, contactId) : opts.lastHotAt,
      supabase
        .from("crm_leads")
        .select("id, status, estimated_value, closed_at, updated_at, created_at")
        .eq("contact_id", contactId)
        .order("created_at", { ascending: false }),
      supabase
        .from("crm_contacts")
        .select("first_name, last_name")
        .eq("id", contactId)
        .maybeSingle(),
    ])

  // Without the contact's leads we cannot tell "none" from "not read":
  // creating one now could duplicate it.
  if (leads.error) {
    console.error("[Pipeline] Leads read failed:", leads.error)
    return { action: "none" }
  }
  const leadRows = (leads.data ?? []) as LeadRow[]
  // Newest open lead, as before; the rest are closed.
  const openLead = leadRows.find((l) => !isClosed(l.status)) ?? null
  const closedLeads = leadRows.filter((l) => isClosed(l.status))
  // Reservations from before the last close belong to a deal already closed
  // (won by the pipeline when it completed, or closed by hand). An
  // unreadable close time (NaN) leaves every reservation out: the safe side.
  const lastClose =
    closedLeads.length > 0 ? Math.max(...closedLeads.map(closeTime)) : -Infinity

  const resRows = ((reservations.data ?? []) as ReservationRow[]).filter(
    (r) => reservationTime(r) > lastClose
  )
  // Newest completion first: the sale that closes the lead.
  const completedRes = resRows
    .filter((r) => r.status === "completed")
    .sort((a, b) => reservationTime(b) - reservationTime(a))
  const hasCompletedRes = completedRes.length > 0
  const activeRes = resRows.find(
    (r) => r.status === "pending_payment" || r.status === "reserved"
  )
  const hasOutbound = (lastOutbound.data?.length ?? 0) > 0
  const isHot = lastHotAt !== null

  // --- Determine target status ---
  let target: LeadStatus | null = null
  if (hasCompletedRes) target = "won"
  else if (activeRes) target = "negotiation"
  else if (hasOutbound && (isHot || resRows.length > 0)) target = "contacted"
  else if (isHot) target = "new"

  if (!target) return { action: "none" }

  const estimatedValue = activeRes
    ? Number(activeRes.total_price_cop) || null
    : completedRes[0]?.total_price_cop != null
      ? Number(completedRes[0].total_price_cop)
      : null
  // A won lead is dated when the sale happened (reports count won leads by
  // closed_at), not when the pipeline got to it.
  const wonAt = completedRes[0]?.completed_at ?? new Date().toISOString()

  const name = contact.data
    ? `${contact.data.first_name}${contact.data.last_name ? " " + contact.data.last_name : ""}`
    : "Cliente"
  const title = activeRes?.product_name
    ? `${activeRes.product_name} — ${name}`
    : `Interés de compra — ${name}`

  // --- No open lead → create (only for meaningful signals) ---
  if (!openLead) {
    // Any leads here are all closed: a new one needs something from after
    // the last close, a reservation (resRows holds only those) or a hot tag.
    // A tag is put on a contact once, so a customer back with the same
    // interest as before does not reopen a lead someone closed; a different
    // hot tag, or a reservation, does. Without this a lead marked lost came
    // back the next day.
    const hotSinceClose = lastHotAt !== null && Date.parse(lastHotAt) > lastClose
    if (closedLeads.length > 0 && resRows.length === 0 && !hotSinceClose) {
      return { action: "none" }
    }
    const { error } = await supabase.from("crm_leads").insert({
      contact_id: contactId,
      title,
      status: target,
      priority: target === "negotiation" || target === "won" ? "high" : "medium",
      source: "whatsapp",
      estimated_value: estimatedValue,
      position: await topOfStage(supabase, target),
      last_contacted_at: hasOutbound ? new Date().toISOString() : null,
      closed_at: target === "won" ? wonAt : null,
    })
    if (error) {
      console.error("[Pipeline] Lead create failed:", error)
      return { action: "none" }
    }
    return { action: "created", status: target }
  }

  // --- Open lead exists → advance only forward ---
  const current = openLead.status
  if (STATUS_ORDER[target] > STATUS_ORDER[current]) {
    const updates: Record<string, unknown> = {
      status: target,
      position: await topOfStage(supabase, target),
    }
    if (target === "won") updates.closed_at = wonAt
    if (estimatedValue && !openLead.estimated_value)
      updates.estimated_value = estimatedValue
    if (hasOutbound) updates.last_contacted_at = new Date().toISOString()

    const { error } = await supabase
      .from("crm_leads")
      .update(updates)
      .eq("id", openLead.id)
    if (error) {
      console.error("[Pipeline] Lead advance failed:", error)
      return { action: "none" }
    }
    return { action: "advanced", status: target }
  }

  return { action: "none" }
}

export interface PipelineSweepResult {
  created: number
  advanced: number
  /** Contacts synced this run, out of `total` hot contacts. */
  processed: number
  total: number
  /** True if the deadline came before every hot contact was synced. */
  cut: boolean
}

/**
 * Daily batch: sync every hot-tagged contact's lead, most recently tagged
 * first, a few at a time, starting no contact after `opts.deadline`.
 */
export async function runPipelineAutomation(
  supabase: AdminClient,
  opts: SweepOptions
): Promise<PipelineSweepResult> {
  const contacts = await hotContacts(supabase)
  let created = 0
  let advanced = 0
  const sweep = await sweepUntil(
    contacts,
    async ({ id, lastHotAt }) => {
      const res = await syncContactPipeline(supabase, id, { lastHotAt })
      if (res.action === "created") created++
      else if (res.action === "advanced") advanced++
    },
    opts
  )
  if (sweep.cut) {
    console.warn(
      `[Pipeline] Daily sweep cut by its deadline: ${sweep.processed} of ${sweep.total} hot contacts synced`
    )
  }
  return { created, advanced, ...sweep }
}
