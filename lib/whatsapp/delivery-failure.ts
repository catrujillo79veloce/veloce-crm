// ---------------------------------------------------------------------------
// A WhatsApp message Telnyx accepted and then could not deliver.
//
// Sending through Telnyx returns "accepted" and the row is saved as sent.
// Seconds later Telnyx may report (message.sent / message.finalized) that it
// never reached the customer: its own spam filter (40015), or WhatsApp
// failing (40008). That used to be one log line: the inbox showed "sent",
// the bot took the message for read, nobody was told, and a new customer
// from a paid ad went without their first answer.
//
// Now, for each such report:
//   1. Find the row by Telnyx's id (channel_metadata.telnyx_ids, see
//      delivery-status.ts). The report can arrive before the row is saved
//      (14-dic: 21:00:08 vs 21:00:08.661), so it is looked for a few times,
//      for up to 18 s: the bot's reply is saved after its product photo is
//      sent, and that send can take up to 15 s (process-inbound.ts).
//   2. Claim that Telnyx id on the row (channel_metadata.delivery[id], with
//      the SQL function crm_claim_delivery_failure). Each send has its own
//      entry: the text and the product photo failing together are both kept,
//      even when their two reports arrive at the same moment, and an id
//      already there is never handled again (Telnyx repeats reports; a late
//      repeat after the resend must not turn the message red again). The
//      inbox shows it in red and the bot's history marks it as not received.
//   3. A follow-up nobody wants anymore (the customer is marked "no
//      contactar", or follow-ups were switched off) is only marked. A reply
//      never is: the customer wrote, and "no contactar" only stops what the
//      bot writes first (follow-ups, campaigns), not its answers.
//   4. A temporary failure (Telnyx: 40005, 40006, 40008, 40014) of the bot's
//      own message is resent ONCE after ~15 s, only if it is still wanted:
//      the customer has not written again, no person took over, the bot is
//      on and the 305's 24-hour window is open. If the customer did write
//      again, the bot's answer to that knows this did not arrive, except
//      when the bot is paused or answered before the failure was known:
//      then a person is told.
//   5. Anything else (40015 spam filter included) is not resent: the same
//      text would be blocked again. A person is told, per customer and per
//      part, so the 10-minute debounce of one alert never hides another.
//      Except: the photo of a reply whose text failed too, and was not
//      resent, adds nothing to the text's alert about that customer; and
//      past ALERT_CEILING customers in 10 minutes (an outage, a wave of the
//      spam filter) one summary replaces the per-customer alerts.
//   A broken channel (bad key, no balance, 305 restricted…) is alerted once
//   for the channel, as before, instead of once per customer.
//
// Time: all of it runs inside the webhook's waitUntil, after Telnyx already
// got its 200, so Telnyx never waits for it. The function stops at its
// maxDuration (60 s), counted from when the report arrived: the pause before
// a resend is shortened to fit the resend and an alert if that fails too,
// and when even a short pause does not fit, a person is told instead.
// ---------------------------------------------------------------------------

import { alertAdminSystemFailure, crmContactUrl } from "@/lib/ai/notify-admin"
import { customerCopies, replyStillWanted, shouldAIReplyToAll } from "@/lib/ai/reply-guards"
import { sendFailureAlert } from "@/lib/integrations/send-failures"
import type { TelnyxEvent } from "@/lib/integrations/telnyx"
import {
  sendWhatsAppMedia,
  sendWhatsAppMessage,
  type SendResult,
} from "@/lib/integrations/whatsapp"
import type { createAdminClient } from "@/lib/supabase/admin"
import { routeForContactIds } from "@/lib/whatsapp/customer-route"
import {
  partOfSend,
  resendOriginOf,
  TELNYX_SPAM_FILTER,
  type DeliveryEntry,
  type DeliveryPart,
} from "@/lib/whatsapp/delivery-status"

type AdminClient = ReturnType<typeof createAdminClient>
export type SendFailedEvent = Extract<TelnyxEvent, { kind: "send_failed" }>

/** Failures Telnyx documents as temporary: worth one more try. */
export const TEMPORARY_CODES = ["40005", "40006", "40008", "40014"]
/**
 * Waits between lookups of the row while it may still be being saved. Usually
 * it is there within a second (the first wait). The last wait takes the
 * lookups to 18 s: past the 15 s the product photo's send may take before
 * the reply is saved. Found that late, a temporary failure is not resent (no
 * time left for the pause): a person is told.
 */
export const LOOKUP_WAITS_MS = [3000, 3000, 3000, 9000]
/** Pause before resending a temporary failure, when there is time for it. */
export const RESEND_DELAY_MS = 15_000
/** Shorter than this, a pause is not worth it: a person is told instead. */
export const MIN_RESEND_DELAY_MS = 8_000
/** A photo waits a bit longer, so that when both parts failed the text goes first. */
export const PHOTO_EXTRA_DELAY_MS = 2_000
/** The checks before a resend (a few small queries). */
const CHECK_RESERVE_MS = 4_000
/** The resend itself: Telnyx's send gives up at 15 s. */
const SEND_RESERVE_MS = 16_000
/** An alert: push (gives up at 5 s) and WhatsApp by Meta (15 s), in parallel. */
const ALERT_RESERVE_MS = 18_000
/** Left unused before the function's limit. */
export const END_MARGIN_MS = 5_000
/** The webhook function's limit when the caller does not say. */
const DEFAULT_MAX_DURATION_S = 60
/** Only sends of the last hour are searched (a few hundred rows). */
const LOOKBACK_MS = 60 * 60 * 1000

export const UNDELIVERED_ALERT = "WhatsApp 305: mensaje no entregado"

/** Customers told about one by one, per alert kind, in ALERT_WINDOW_MS. */
export const ALERT_CEILING = 3
export const ALERT_WINDOW_MS = 10 * 60 * 1000

/**
 * The ceiling on per-customer alerts. A short WhatsApp outage (40008) or a
 * wave of Telnyx's spam filter (40015) at a busy hour can hit dozens of
 * customers in minutes; one push and one WhatsApp each would bury the
 * operator. The first ALERT_CEILING customers of a kind in the window are
 * told about one by one (again for one of them: a second part, a second
 * failure). The next one gets a single summary that sends the operator to
 * the inbox, where every undelivered message is in red; after it, nothing
 * more until the window passes. It counts customers, not alerts: one
 * customer can take two (text and photo), so a wave gives up to about
 * 2 × ALERT_CEILING + 1, and notify-admin.ts's own cap (5 per kind) cuts
 * before that.
 *
 * In memory, per server instance, like the debounce of notify-admin.ts:
 * reports landing on different instances each have their own ceiling.
 * Failures that are not marked in the inbox (no row found, mark not
 * written) skip it, since the summary's "see the inbox" would not find them.
 * Whenever notify-admin holds an alert back (its own cap or debounce), the
 * summary goes out instead (tellPerson), so no failure is dropped silently.
 */
export class AlertCeiling {
  private told = new Map<string, Map<string, number>>()
  private summaryAt = new Map<string, number>()

  /** A summary of `kind` went out at `now`: one by one is over for the window. */
  noteSummary(kind: string, now: number): void {
    this.summaryAt.set(kind, now)
  }

  claim(kind: string, customer: string, now: number): "alert" | "summary" | "quiet" {
    const told = this.told.get(kind) ?? new Map<string, number>()
    this.told.set(kind, told)
    told.forEach((at, who) => {
      if (now - at >= ALERT_WINDOW_MS) told.delete(who)
    })
    if (told.has(customer)) return "alert"
    const summary = this.summaryAt.get(kind)
    if (summary !== undefined && now - summary < ALERT_WINDOW_MS) return "quiet"
    if (told.size < ALERT_CEILING) {
      told.set(customer, now)
      return "alert"
    }
    this.summaryAt.set(kind, now)
    return "summary"
  }
}

/** Title of the summary alert for `kind`. */
export function manyCustomersKind(kind: string): string {
  return `${kind} (varios clientes)`
}

/**
 * When the work for a report must be over: `maxDurationSeconds` after it
 * arrived (`startedAt`, ms), minus a margin.
 */
export function deliveryDeadline(startedAt: number, maxDurationSeconds: number): number {
  return startedAt + maxDurationSeconds * 1000 - END_MARGIN_MS
}

/**
 * The pause before resending, with `msLeft` until the deadline: what is left
 * after the pause must cover the checks, the resend and an alert if it fails.
 * Null when not even MIN_RESEND_DELAY_MS fits.
 */
export function resendPause(part: DeliveryPart, msLeft: number): number | null {
  const wanted = RESEND_DELAY_MS + (part === "photo" ? PHOTO_EXTRA_DELAY_MS : 0)
  const pause = Math.min(wanted, msLeft - CHECK_RESERVE_MS - SEND_RESERVE_MS - ALERT_RESERVE_MS)
  return pause >= MIN_RESEND_DELAY_MS ? pause : null
}

export interface DeliveryDeps {
  sleep: (ms: number) => Promise<void>
  sendText: typeof sendWhatsAppMessage
  sendMedia: typeof sendWhatsAppMedia
  alert: typeof alertAdminSystemFailure
  now: () => Date
  ceiling: AlertCeiling
}

export interface DeliveryOptions {
  /** Epoch ms by which everything must be done (deliveryDeadline). */
  deadline?: number
}

const LIVE: DeliveryDeps = {
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  sendText: sendWhatsAppMessage,
  sendMedia: sendWhatsAppMedia,
  alert: alertAdminSystemFailure,
  now: () => new Date(),
  ceiling: new AlertCeiling(),
}

export type DeliveryOutcome =
  /** No row has that Telnyx id: a person was told with what the report says. */
  | "not_found"
  /** This Telnyx id was already handled (Telnyx sent the report again). */
  | "duplicate"
  /** The whole channel is failing: one alert for the channel. */
  | "channel_alert"
  /** Temporary failure, resent once. */
  | "resent"
  /** The customer wrote again and the bot, on, answers knowing it failed. */
  | "left_to_bot"
  /** A follow-up nobody wants anymore: only marked. */
  | "not_wanted"
  /** A person was told about this customer. */
  | "alerted"
  /** A photo whose text failed too: the text's alert already names the customer. */
  | "covered"
  /** Many customers at once: one summary alert for them all (this one in it). */
  | "summarized"

interface SentRow {
  id: string
  contact_id: string
  body: string | null
  media_url: string | null
  team_member_id: string | null
  occurred_at: string | null
  channel_metadata: Record<string, unknown> | null
}

export async function recordDeliveryFailure(
  supabase: AdminClient,
  event: SendFailedEvent,
  deps: Partial<DeliveryDeps> = {},
  options: DeliveryOptions = {}
): Promise<DeliveryOutcome> {
  const d: DeliveryDeps = { ...LIVE, ...deps }
  const deadline =
    options.deadline ?? deliveryDeadline(d.now().getTime(), DEFAULT_MAX_DURATION_S)
  const known = sendFailureAlert(event.code, "telnyx")
  const channelWide = !!known && !known.perCustomer
  const codeText = describeCode(event)

  // --- 1. The row of the message ---
  const row = await findSentRow(supabase, event.telnyxId, d)
  if (!row) {
    console.error("[Delivery] Undelivered message not in the CRM:", event.telnyxId || "-")
    const who = event.recipient ? ` para ${event.recipient}` : ""
    if (known && channelWide) {
      await d.alert(known.kind, `Telnyx no entregó un mensaje${who} (${codeText}). ${known.hint}`)
    } else {
      const address = event.recipient || event.telnyxId || "sin destinatario"
      await tellPerson(d, {
        kind: known?.kind ?? UNDELIVERED_ALERT,
        customer: address,
        subject: address,
        text: `Telnyx no entregó un mensaje del CRM${who} (${codeText}) y no se encontró en la conversación.`,
        hint: known?.hint,
        marked: false,
      })
    }
    return "not_found"
  }

  // --- 2. Claim this send, once ---
  const meta = row.channel_metadata ?? {}
  const origin = resendOriginOf(meta, event.telnyxId)
  const entry: DeliveryEntry = {
    part: partOfSend(meta, event.telnyxId),
    code: event.code,
    title: event.title,
    detail: event.detail,
    ...(event.meta !== undefined ? { meta: event.meta } : {}),
    at: d.now().toISOString(),
    ...(origin ? { resend_of: origin } : {}),
  }
  const claim = await supabase.rpc("crm_claim_delivery_failure", {
    p_interaction_id: row.id,
    p_telnyx_id: event.telnyxId,
    p_entry: entry,
  })
  // Unwritable: still tell a person, but never resend (a second report
  // could not see this one and would resend too).
  const recorded = !claim.error && claim.data != null
  if (claim.error) {
    console.error(
      "[Delivery] Could not record the failure:",
      claim.error,
      claim.error.code === "PGRST202"
        ? "— crm_claim_delivery_failure is missing: apply supabase/migrations/010_delivery_failures.sql"
        : ""
    )
  } else if (!recorded) {
    console.log("[Delivery] Already handled:", event.telnyxId)
    return "duplicate"
  }
  // From here on the bot's next read of the history sees the mark.
  const markedAt = d.now().getTime()

  const { data: contact } = await supabase
    .from("crm_contacts")
    .select("first_name, last_name, whatsapp_phone")
    .eq("id", row.contact_id)
    .maybeSingle()
  const phone: string | null = contact?.whatsapp_phone || event.recipient || null
  const name =
    [contact?.first_name, contact?.last_name].filter(Boolean).join(" ") ||
    phone ||
    "el cliente"
  const what = whatWasSent(meta, row, entry.part)
  const where = `${name} (${crmContactUrl(row.contact_id)})`

  if (known && channelWide) {
    await d.alert(known.kind, `${what} no le llegó a ${where} (${codeText}). ${known.hint}`)
    return "channel_alert"
  }

  // --- 3. A follow-up nobody wants anymore: marked only ---
  // Not a reply: a customer marked "no contactar" who writes still gets the
  // bot's answer, so a failed answer is resent or a person is told.
  const followup = meta.ai_generated === true && meta.followup === true
  if (recorded && followup) {
    try {
      const copies = await customerCopies(supabase, row.contact_id, phone)
      const unwanted = await unwantedReason(supabase, copies)
      if (unwanted) {
        console.log("[Delivery] Not resent nor alerted:", unwanted, row.contact_id)
        return "not_wanted"
      }
    } catch (e) {
      console.error("[Delivery] Contact status lookup failed:", e)
    }
  }

  // --- 4. A temporary failure of the bot's message: one more try ---
  const wasResend = !!origin
  let why = whyNotDelivered(event, codeText, wasResend)
  const answering = typeof meta.answering === "string" ? meta.answering : ""
  if (
    recorded &&
    phone &&
    TEMPORARY_CODES.includes(event.code) &&
    resendable(row, meta, entry.part, answering, wasResend)
  ) {
    const pause = resendPause(entry.part, deadline - d.now().getTime())
    if (pause === null) {
      console.log("[Delivery] No time left to resend:", row.contact_id)
      why += "; no quedó tiempo para reenviarlo"
    } else {
      await d.sleep(pause)
      const verdict = await resendVerdict(supabase, {
        row,
        answering,
        phone,
        markedAt,
        followup,
        now: d.now(),
      })
      if (verdict.action === "left_to_bot" || verdict.action === "not_wanted") {
        console.log("[Delivery] Not resent:", verdict.action, verdict.reason, row.contact_id)
        return verdict.action
      }
      if (verdict.action === "tell") {
        console.log("[Delivery] Not resent:", verdict.reason, row.contact_id)
        if (verdict.why) why += `; ${verdict.why}`
      } else if (deadline - d.now().getTime() < SEND_RESERVE_MS + ALERT_RESERVE_MS) {
        console.log("[Delivery] No time left to resend after the checks:", row.contact_id)
        why += "; no quedó tiempo para reenviarlo"
      } else {
        const via = { provider: "telnyx" as const }
        const sent =
          entry.part === "photo"
            ? await d.sendMedia(phone, "image", row.media_url as string, undefined, undefined, via)
            : await d.sendText(phone, row.body as string, via)
        if (sent.ok) {
          await markResent(supabase, row.id, event.telnyxId, sent, d.now())
          console.log("[Delivery] Resent after", event.code, "for", row.contact_id, entry.part)
          return "resent"
        }
        why += `, y al reenviarlo tampoco salió (${sent.error ?? "sin detalle"})`
      }
    }
  }

  // --- 5. Tell a person about this customer (and this part) ---
  if (entry.part === "photo" && textFailedToo(claim.data, event.telnyxId)) {
    console.log("[Delivery] Photo not alerted, its text's alert names the customer:", row.contact_id)
    return "covered"
  }
  return await tellPerson(d, {
    kind: known?.kind ?? UNDELIVERED_ALERT,
    customer: row.contact_id,
    subject: entry.part === "photo" ? `${row.contact_id}:foto` : row.contact_id,
    text: `${what} no le llegó a ${where}: ${why}.`,
    hint: known?.hint,
    marked: recorded,
  })
}

/**
 * Tell a person about one customer, under the ceiling (AlertCeiling): past
 * it, one summary sends the operator to the inbox instead. A failure the
 * inbox does not show in red (`marked` false) skips the ceiling. If
 * notify-admin holds the alert back (its cap of 5 per kind, or this subject
 * told minutes ago), the summary goes out instead (notify-admin sends it at
 * most once per 10 minutes).
 */
async function tellPerson(
  d: DeliveryDeps,
  alert: {
    kind: string
    /** Who it is about: the contact, or the address when there is no row. */
    customer: string
    /** notify-admin's debounce key: per customer and part. */
    subject: string
    /** What happened, as a sentence. */
    text: string
    /** What to do, when the code has its own advice. */
    hint?: string
    /** Whether the inbox shows this failure ("No entregado"). */
    marked: boolean
  }
): Promise<"alerted" | "summarized"> {
  const now = d.now().getTime()
  const turn = alert.marked ? d.ceiling.claim(alert.kind, alert.customer, now) : "alert"
  if (turn === "quiet") {
    console.log("[Delivery] Not alerted one by one (many customers at once):", alert.customer)
    return "summarized"
  }
  if (turn === "alert") {
    const sent = await d.alert(
      alert.kind,
      `${alert.text} ${alert.hint ?? "Escríbele desde el celular."}`,
      { subject: alert.subject }
    )
    if (sent) return "alerted"
    console.log("[Delivery] Alert held back by notify-admin, summary instead:", alert.customer)
    d.ceiling.noteSummary(alert.kind, now)
  }
  await d.alert(
    manyCustomersKind(alert.kind),
    `Hay mensajes del CRM que no les están llegando a varios clientes. El último: ${alert.text} Para no llenarte de avisos, por 10 minutos no se avisa uno por uno: en la bandeja los que no llegaron salen en rojo, "No entregado"; si no ves alguno ahí, revisa los chats de WhatsApp en el celular. ${alert.hint ?? "Escríbeles desde el celular."}`
  )
  return "summarized"
}

/**
 * Whether the claim (the row's channel_metadata after it) shows that the text
 * of this same message failed too, with a failure that is never resent: then
 * that text's report alerts about this customer, or already did.
 */
function textFailedToo(claimed: unknown, photoId: string): boolean {
  const delivery = (claimed as { delivery?: unknown } | null)?.delivery
  if (!delivery || typeof delivery !== "object") return false
  return Object.entries(delivery as Record<string, Partial<DeliveryEntry> | null>).some(
    ([id, e]) =>
      id !== photoId &&
      e?.part === "message" &&
      typeof e.code === "string" &&
      !TEMPORARY_CODES.includes(e.code) &&
      !e.resent
  )
}

/** The row holding this Telnyx id, looked for again while it may be in flight. */
async function findSentRow(
  supabase: AdminClient,
  telnyxId: string,
  d: DeliveryDeps
): Promise<SentRow | null> {
  if (!telnyxId) return null
  for (let attempt = 0; ; attempt++) {
    const since = new Date(d.now().getTime() - LOOKBACK_MS).toISOString()
    // jsonb @> (PostgREST "cs"): {"telnyx_ids": [id]} matches a row whose
    // telnyx_ids array holds that id. The occurred_at index narrows it first.
    const { data, error } = await supabase
      .from("crm_interactions")
      .select("id, contact_id, body, media_url, team_member_id, occurred_at, channel_metadata")
      .eq("type", "whatsapp_message")
      .eq("direction", "outbound")
      .gte("occurred_at", since)
      .contains("channel_metadata", { telnyx_ids: [telnyxId] })
      .order("occurred_at", { ascending: false })
      .limit(1)
    if (error) console.error("[Delivery] Row lookup failed:", error)
    const row = (data ?? [])[0] as SentRow | undefined
    if (row) return row
    if (attempt >= LOOKUP_WAITS_MS.length) return null
    await d.sleep(LOOKUP_WAITS_MS[attempt])
  }
}

/** Only the bot's own messages, once, and only with something to send. */
function resendable(
  row: SentRow,
  meta: Record<string, unknown>,
  part: DeliveryPart,
  answering: string,
  wasResend: boolean
): boolean {
  // `answering` (the customer's message it answered) is what says whether
  // the conversation moved on; a message without it is not resent.
  if (meta.ai_generated !== true || !answering || wasResend) return false
  return part === "photo" ? !!row.media_url : !!row.body
}

/**
 * Why a follow-up is no longer wanted: a copy of the customer is marked "no
 * contactar", or follow-ups were switched off. Null when it still is. Throws
 * when it cannot be read. Only for follow-ups: replies always are wanted.
 */
async function unwantedReason(
  supabase: AdminClient,
  contactIds: string[]
): Promise<"do_not_contact" | "followups_off" | null> {
  const { data: blocked, error } = await supabase
    .from("crm_contacts")
    .select("id")
    .in("id", contactIds)
    .eq("status", "do_not_contact")
    .limit(1)
  if (error) throw new Error(`crm_contacts: ${error.message}`)
  if ((blocked ?? []).length > 0) return "do_not_contact"
  const { data: setting, error: settingError } = await supabase
    .from("crm_app_settings")
    .select("value")
    .eq("key", "followup_messages_enabled")
    .maybeSingle()
  if (settingError) throw new Error(`crm_app_settings: ${settingError.message}`)
  if (setting?.value === false) return "followups_off"
  return null
}

type Verdict =
  | { action: "resend"; reason?: undefined }
  | { action: "left_to_bot"; reason: string }
  | { action: "not_wanted"; reason: string }
  /** Not resent: a person is told, with `why` added to the reason. */
  | { action: "tell"; reason: string; why?: string }

/**
 * The look before resending, after the pause. The same as before the bot's
 * first send (replyStillWanted): the customer's newest message is still the
 * one it answered, and the bot is on for every copy of the customer (a person
 * writing from the inbox or the phone pauses it). Plus: a follow-up still
 * wanted at all (unwantedReason), and the 305's window with them still open.
 */
async function resendVerdict(
  supabase: AdminClient,
  args: {
    row: SentRow
    answering: string
    phone: string
    markedAt: number
    followup: boolean
    now: Date
  }
): Promise<Verdict> {
  const { row, phone } = args
  try {
    const copies = await customerCopies(supabase, row.contact_id, phone)
    const unwanted = args.followup ? await unwantedReason(supabase, copies) : null
    if (unwanted) return { action: "not_wanted", reason: unwanted }

    const wanted = await replyStillWanted(supabase, row.contact_id, "whatsapp_message", args.answering, {
      phone,
    })
    if (!wanted.ok && wanted.reason === "newer_message") {
      return await newerMessageVerdict(supabase, copies, row, args.markedAt)
    }
    if (!wanted.ok) return { action: "tell", reason: wanted.reason ?? "not_wanted" }

    const route = await routeForContactIds(supabase, copies, args.now)
    if (route.provider !== "telnyx" || !route.windowOpen) {
      return { action: "tell", reason: "window_closed" }
    }
    return { action: "resend" }
  } catch (e) {
    console.error("[Delivery] Resend check failed:", e)
    return { action: "tell", reason: "lookup_failed" }
  }
}

/**
 * The customer wrote again. The bot's answer to that reads its history, where
 * this message is marked as not received, and answers accordingly. Not
 * always: if the bot is paused or off nobody answers, and if they wrote
 * before the failure was marked, the bot already read the history without
 * the mark. Then a person is told.
 */
async function newerMessageVerdict(
  supabase: AdminClient,
  copies: string[],
  row: SentRow,
  markedAt: number
): Promise<Verdict> {
  const gate = await shouldAIReplyToAll(supabase, copies)
  if (!gate.ok) {
    return {
      action: "tell",
      reason: `newer_message_bot_off:${gate.reason ?? "-"}`,
      why: "el cliente volvió a escribir, pero el bot está pausado o apagado con él",
    }
  }
  // Their first message after this one. Its WhatsApp time is when they sent
  // it, before the bot read anything for it: at or after the mark means the
  // bot's read came after the mark too.
  const { data, error } = row.occurred_at
    ? await supabase
        .from("crm_interactions")
        .select("occurred_at")
        .in("contact_id", copies)
        .eq("type", "whatsapp_message")
        .eq("direction", "inbound")
        .gt("occurred_at", row.occurred_at)
        .order("occurred_at", { ascending: true })
        .limit(1)
    : { data: null, error: null }
  if (error) throw new Error(`crm_interactions: ${error.message}`)
  const firstNewer = (data ?? [])[0] as { occurred_at: string } | undefined
  if (!firstNewer || Date.parse(firstNewer.occurred_at) < markedAt) {
    return {
      action: "tell",
      reason: "newer_message_before_mark",
      why: "el cliente volvió a escribir antes de saberse la falla, así que el bot pudo contestarle sin saber que esto no le llegó",
    }
  }
  return { action: "left_to_bot", reason: "newer_message" }
}

/**
 * The resend went out: the failure remembers it, and the new id is added to
 * telnyx_ids so a failure of the resend finds the row too (and is not resent
 * again). One atomic update (crm_record_delivery_resend): the other part's
 * entry, written at the same time by another report, is kept.
 */
async function markResent(
  supabase: AdminClient,
  rowId: string,
  failedId: string,
  sent: SendResult,
  now: Date
): Promise<void> {
  const { data, error } = await supabase.rpc("crm_record_delivery_resend", {
    p_interaction_id: rowId,
    p_telnyx_id: failedId,
    p_resent: { at: now.toISOString(), ...(sent.messageId ? { telnyx_id: sent.messageId } : {}) },
  })
  if (error) console.error("[Delivery] Resent, but the row was not updated:", error)
  else if (data == null) console.error("[Delivery] Resent, but the failure was not on the row:", rowId)
}

function describeCode(event: SendFailedEvent): string {
  const detail =
    event.detail && event.detail !== event.title ? ` — ${event.detail.slice(0, 200)}` : ""
  return [event.code, event.title].filter(Boolean).join(": ") + detail || "sin código"
}

function whyNotDelivered(event: SendFailedEvent, codeText: string, wasResend: boolean): string {
  const base =
    event.code === TELNYX_SPAM_FILTER
      ? `Telnyx bloqueó el mensaje con su filtro de spam (${codeText})`
      : `WhatsApp no lo entregó (${codeText})`
  return wasResend ? `${base}; ya se había reenviado una vez` : base
}

/** What the message was, for the alert. */
function whatWasSent(meta: Record<string, unknown>, row: SentRow, part: DeliveryPart): string {
  if (part === "photo") return "La foto que mandó el bot"
  if (meta.followup === true) return "El seguimiento automático del bot"
  if (meta.ai_generated === true) return "La respuesta del bot"
  if (meta.via === "admin_whatsapp_reply") return "La respuesta que mandaste desde un aviso"
  if (meta.review_request === true) return "La solicitud de reseña"
  if (meta.marketing === true) return "El mensaje de la campaña"
  if (row.team_member_id || meta.sent_by) return "El mensaje que se mandó desde el CRM"
  return "Un mensaje del CRM"
}
