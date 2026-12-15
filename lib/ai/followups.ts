// ---------------------------------------------------------------------------
// Follow-up engine.
//
// Auto-creates follow-up TASKS (crm_tasks with task_type='followup') for hot
// leads that have gone quiet, so no interested customer slips through the
// cracks. Also builds the daily digest text for the admin.
//
// "Hot" = contact carries one of the buying-intent tags applied by the intent
// classifier (interes_compra, separar_bici, agendar_visita); see hot-contacts.ts.
//
// crm_tasks.assigned_to and created_by are required (uuid NOT NULL, foreign
// keys to crm_team_members, no default): the tasks go to one active team
// member, the admin first. Until Dec 2026 the insert left them out, every
// insert failed (23502) and no task or digest ever came out.
//
// One follow-up per quiet spell: a contact gets no new task while one is open,
// nor after someone completed or cancelled the one made since the customer's
// last message (closing a task leaves no interaction, so without this the
// same task came back the next day). The spell and its 21-day limit count
// from the customer's last message: the shop writing, or a campaign, does
// not start a new one. Contacts marked do_not_contact or
// merged, and contacts whose leads are all won or lost, get none.
//
// Nothing in the database stops two runs at the same time (a double trigger)
// from both creating a contact's task: a unique index would also make the
// contact merge (crm_merge_contacts moves every task to the keeper) fail when
// both copies have one open. Rare, and the cost is a repeated task.
// ---------------------------------------------------------------------------

import type { createAdminClient } from "@/lib/supabase/admin"
import { hotContactIds, sweepUntil, type SweepOptions } from "@/lib/ai/hot-contacts"

type AdminClient = ReturnType<typeof createAdminClient>

/** Default cap on tasks created per run (the first runs find ~120 at once). */
const MAX_FOLLOWUP_TASKS_PER_RUN = 15

export interface GenerateOptions extends SweepOptions {
  /** Most tasks created in one run. Default MAX_FOLLOWUP_TASKS_PER_RUN. */
  maxCreate?: number
}

export interface GenerateResult {
  created: number
  skipped: number
  /** Hot contacts checked this run, out of `total`. */
  processed: number
  total: number
  /** True if some hot contacts were not checked (deadline or cap). */
  cut: boolean
  /** True if the run stopped because it reached `maxCreate`. */
  capped: boolean
  /**
   * Set when the step stopped for a reason that would repeat for every
   * contact: no team member to own the tasks, or an insert the database
   * refuses (e.g. a missing required column). Goes to the cron's log line.
   */
  error?: string
}

async function getSetting(supabase: AdminClient, key: string): Promise<unknown> {
  const { data } = await supabase
    .from("crm_app_settings")
    .select("value")
    .eq("key", key)
    .maybeSingle()
  return data?.value ?? null
}

/**
 * The team member the automatic tasks are assigned to and created by: an
 * active admin, else an active manager, else any active member (the oldest
 * of each). Null if there is none or the read failed.
 */
export async function followupOwner(supabase: AdminClient): Promise<string | null> {
  const { data, error } = await supabase
    .from("crm_team_members")
    .select("id, role")
    .eq("is_active", true)
    .order("created_at", { ascending: true })
  if (error) {
    console.error("[Followups] Team members read failed:", error)
    return null
  }
  const members = (data ?? []) as { id: string; role: string }[]
  const owner =
    members.find((m) => m.role === "admin") ??
    members.find((m) => m.role === "manager") ??
    members[0]
  return owner?.id ?? null
}

type InsertError = { code?: string; message?: string; details?: string }

/**
 * Whether a failed task insert would fail the same way for every contact
 * (constraint, bad value, unknown column, PostgREST refusal), so the sweep
 * should stop instead of logging it ~120 times. Network errors and timeouts
 * are not: the next contact may go through. Nor are PGRST000–003, PostgREST
 * failing to reach the database or waiting for a free connection. Callers
 * handle a contact that is gone before asking.
 */
function failsForEveryContact(error: InsertError): boolean {
  const code = error.code ?? ""
  if (/^PGRST00[0-3]$/.test(code)) return false
  return /^(22|23|42)/.test(code) || code.startsWith("PGRST")
}

/** The contact was deleted or merged away after the hot list was read. */
function contactGone(error: InsertError): boolean {
  return error.code === "23503" && /contact_id/.test(`${error.message} ${error.details}`)
}

/** crm_contacts.status values that rule out a follow-up. */
const NO_FOLLOWUP_STATUSES = ["do_not_contact", "merged"]

const isClosedLead = (status: unknown) => status === "won" || status === "lost"

/**
 * Scan hot leads (most recently tagged first, a few at a time, starting none
 * after `opts.deadline`) and create follow-up tasks for ones that have gone
 * quiet, at most `opts.maxCreate` per run.
 */
export async function generateFollowups(
  supabase: AdminClient,
  opts: GenerateOptions
): Promise<GenerateResult> {
  const none: GenerateResult = {
    created: 0,
    skipped: 0,
    processed: 0,
    total: 0,
    cut: false,
    capped: false,
  }
  const autoCreate = await getSetting(supabase, "followup_auto_create")
  if (autoCreate === false) return none

  const owner = await followupOwner(supabase)
  if (!owner) {
    const error = "no active team member to assign the follow-up tasks to"
    console.error(`[Followups] No tasks created: ${error}`)
    return { ...none, error }
  }

  const staleDays = Number((await getSetting(supabase, "followup_stale_days")) ?? 2)
  const maxCreate = Math.max(0, opts.maxCreate ?? MAX_FOLLOWUP_TASKS_PER_RUN)
  const now = Date.now()
  const staleBefore = new Date(now - staleDays * 24 * 3600 * 1000).toISOString()
  const notTooOld = new Date(now - 21 * 24 * 3600 * 1000).toISOString()

  // Contacts carrying a hot tag, newest first
  const contactIds = await hotContactIds(supabase)
  if (contactIds.length === 0) return none

  let created = 0
  let skipped = 0
  // Tasks created or being created: claimed before the insert's await, so
  // workers running side by side can never pass maxCreate together.
  let claimed = 0
  // First insert error that would repeat for every contact; ends the sweep.
  let halted: string | undefined

  const sweep = await sweepUntil(
    contactIds,
    async (contactId) => {
      if (halted || claimed >= maxCreate) return "stop"

      const [existing, activeRes, lastAny, lastIn] = await Promise.all([
        // A pending follow-up task already exists
        supabase
          .from("crm_tasks")
          .select("id")
          .eq("contact_id", contactId)
          .eq("task_type", "followup")
          .in("status", ["pending", "in_progress"])
          .limit(1),
        // The contact already has an active reservation or appointment
        supabase
          .from("crm_reservations")
          .select("id")
          .eq("contact_id", contactId)
          .in("status", ["pending_payment", "reserved"])
          .limit(1),
        // Last message either way: someone wrote recently, still talking.
        // Internal notes are not messages to the customer.
        supabase
          .from("crm_interactions")
          .select("occurred_at")
          .eq("contact_id", contactId)
          .in("direction", ["inbound", "outbound"])
          .order("occurred_at", { ascending: false })
          .limit(1),
        // The customer's last message: the quiet spell is counted from it,
        // so a message from the shop or a campaign neither revives a
        // customer quiet for months nor brings back a closed task.
        supabase
          .from("crm_interactions")
          .select("occurred_at")
          .eq("contact_id", contactId)
          .eq("direction", "inbound")
          .order("occurred_at", { ascending: false })
          .limit(1),
      ])
      if (existing.error || activeRes.error || lastAny.error || lastIn.error) {
        console.error(
          "[Followups] Read failed, contact skipped:",
          existing.error ?? activeRes.error ?? lastAny.error ?? lastIn.error
        )
        skipped++
        return
      }
      if ((existing.data?.length ?? 0) > 0 || (activeRes.data?.length ?? 0) > 0) {
        skipped++
        return
      }

      // In the stale window: nobody wrote for staleDays, and the customer
      // wrote within 21 days (beyond that it's cold, not a follow-up).
      const lastAnyAt = lastAny.data?.[0]?.occurred_at as string | undefined
      const lastAt = lastIn.data?.[0]?.occurred_at as string | undefined
      if (!lastAnyAt || !lastAt || lastAnyAt > staleBefore || lastAt < notTooOld) {
        skipped++
        return
      }

      const [handled, contactRead, leadsRead] = await Promise.all([
        // A follow-up task (open or not) made since the customer's last
        // message: this quiet spell already got one. One someone completed or
        // cancelled stays done until the customer writes again.
        supabase
          .from("crm_tasks")
          .select("id")
          .eq("contact_id", contactId)
          .eq("task_type", "followup")
          .gte("created_at", lastAt)
          .limit(1),
        // Name for the task title; status to leave out who must not be
        // contacted.
        supabase
          .from("crm_contacts")
          .select("first_name, last_name, status")
          .eq("id", contactId)
          .maybeSingle(),
        supabase.from("crm_leads").select("status").eq("contact_id", contactId),
      ])
      // A read that failed is no answer: try again on the next run.
      if (handled.error || contactRead.error || leadsRead.error) {
        console.error(
          "[Followups] Read failed, contact skipped:",
          handled.error ?? contactRead.error ?? leadsRead.error
        )
        skipped++
        return
      }
      const contact = contactRead.data
      const leads = leadsRead.data ?? []
      if (
        (handled.data?.length ?? 0) > 0 ||
        // Gone since the hot list was read, or not to be contacted.
        !contact ||
        NO_FOLLOWUP_STATUSES.includes(contact.status as string) ||
        // Bought or lost: the pipeline opens a new lead if they come back with
        // a new interest (pipeline.ts), and that lead brings the follow-up.
        (leads.length > 0 && leads.every((l) => isClosedLead(l.status)))
      ) {
        skipped++
        return
      }
      const name = `${contact.first_name}${contact.last_name ? " " + contact.last_name : ""}`

      // Another worker may have reached the cap, or stopped the sweep, while
      // this one was reading.
      if (halted || claimed >= maxCreate) return "stop"
      claimed++

      const { error } = await supabase.from("crm_tasks").insert({
        title: `Seguir cliente interesado: ${name}`,
        description:
          "Lead con intención de compra que lleva días sin responder. Escríbele para retomar y cerrar.",
        contact_id: contactId,
        assigned_to: owner,
        created_by: owner,
        status: "pending",
        priority: "high",
        due_date: new Date().toISOString(),
        task_type: "followup",
        source: "auto",
      })

      if (!error) {
        created++
        return
      }
      claimed--
      if (contactGone(error) || !failsForEveryContact(error)) {
        console.error("[Followups] Insert failed:", error)
        skipped++
        return
      }
      if (!halted) {
        halted = `task insert refused (${error.code}): ${error.message}`
        console.error("[Followups] Insert refused, sweep stopped:", error)
      }
      return "stop"
    },
    opts
  )

  const capped = created >= maxCreate
  if (sweep.cut) {
    const why = halted
      ? "by an insert error"
      : capped
        ? `at the cap of ${maxCreate} tasks`
        : "by its deadline"
    console.warn(
      `[Followups] Run cut ${why}: ${sweep.processed} of ${sweep.total} hot contacts checked`
    )
  }
  return { created, skipped, ...sweep, capped, ...(halted ? { error: halted } : {}) }
}

/**
 * Build a short digest of follow-up tasks due today / overdue.
 * Returns null if there's nothing to report.
 *
 * Reads at most 20 tasks and names the 6 due longest ago, then "…y N más":
 * about a dozen lines however many contacts there are, and past 20 open
 * tasks the count in the title stays at 20. The cron sends it only as a
 * WhatsApp text through sendToOperators (Meta, the old bot number; no push
 * notification, no template). If that number's 24 h window with the
 * operator is closed, Meta refuses it, the cron logs digestSent: false and
 * nothing retries; the tasks are still in CRM → Tareas.
 */
export async function buildFollowupDigest(
  supabase: AdminClient
): Promise<string | null> {
  const enabled = await getSetting(supabase, "followup_digest_enabled")
  if (enabled === false) return null

  const endOfToday = new Date()
  endOfToday.setHours(23, 59, 59, 999)

  const { data: tasks } = await supabase
    .from("crm_tasks")
    .select("title, due_date, contact:crm_contacts ( first_name, last_name )")
    .eq("task_type", "followup")
    .in("status", ["pending", "in_progress"])
    .lte("due_date", endOfToday.toISOString())
    .order("due_date", { ascending: true })
    .limit(20)

  if (!tasks || tasks.length === 0) return null

  const names = tasks
    .slice(0, 6)
    .map((t) => {
      const c = t.contact as { first_name?: string; last_name?: string } | null
      return c ? `• ${c.first_name ?? ""} ${c.last_name ?? ""}`.trim() : "• Cliente"
    })
    .join("\n")

  const extra = tasks.length > 6 ? `\n…y ${tasks.length - 6} más` : ""

  return (
    `📋 *Seguimientos pendientes (${tasks.length})*\n\n` +
    `Clientes interesados que vale la pena retomar hoy:\n${names}${extra}\n\n` +
    `Revisa todos en el CRM → Tareas.`
  )
}
