// ---------------------------------------------------------------------------
// A WhatsApp message Telnyx accepted and then could not deliver.
//
// Sending through Telnyx returns "accepted" and the row is saved as sent.
// Seconds later Telnyx may report (message.finalized) that it never reached
// the customer: its own spam filter (40015), or WhatsApp failing (40008).
// That used to be one log line: the inbox showed "sent", the bot took the
// message for read, nobody was told, and a new customer from a paid ad went
// without their first answer.
//
// Now, for each such report:
//   1. Find the row by Telnyx's id (channel_metadata.telnyx_ids, see
//      delivery-status.ts). The report can arrive before the row is saved
//      (14-dic: 21:00:08 vs 21:00:08.661), so it is looked for a few times.
//   2. Write channel_metadata.delivery_failed on it. The inbox shows it in
//      red and the bot's history marks the message as not received.
//   3. A temporary failure (Telnyx: 40005, 40006, 40008, 40014) of the
//      bot's own message is resent ONCE after ~20 s, only if it is still
//      wanted: the customer has not written again, no person took over, the
//      bot is on and the 305's 24-hour window is open.
//   4. Anything else (40015 spam filter included) is not resent: the same
//      text would be blocked again. A person is told, per customer, so the
//      10-minute debounce of one customer's alert never hides another's.
//   A broken channel (bad key, no balance, 305 restricted…) is alerted once
//   for the channel, as before, instead of once per customer.
//
// All of it runs inside the webhook's waitUntil (60 s).
// ---------------------------------------------------------------------------

import { alertAdminSystemFailure, crmContactUrl } from "@/lib/ai/notify-admin"
import { customerCopies, replyStillWanted } from "@/lib/ai/reply-guards"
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
  deliveryResentOf,
  TELNYX_SPAM_FILTER,
  type DeliveryFailure,
  type DeliveryResent,
} from "@/lib/whatsapp/delivery-status"

type AdminClient = ReturnType<typeof createAdminClient>
export type SendFailedEvent = Extract<TelnyxEvent, { kind: "send_failed" }>

/** Failures Telnyx documents as temporary: worth one more try. */
export const TEMPORARY_CODES = ["40005", "40006", "40008", "40014"]
/** Waits between lookups of the row while it may still be being saved. */
export const LOOKUP_WAITS_MS = [3000, 3000, 3000]
/** Pause before resending a temporary failure. */
export const RESEND_DELAY_MS = 20_000
/** Only sends of the last hour are searched (a few hundred rows). */
const LOOKBACK_MS = 60 * 60 * 1000

export const UNDELIVERED_ALERT = "WhatsApp 305: mensaje no entregado"

export interface DeliveryDeps {
  sleep: (ms: number) => Promise<void>
  sendText: typeof sendWhatsAppMessage
  sendMedia: typeof sendWhatsAppMedia
  alert: typeof alertAdminSystemFailure
  now: () => Date
}

const LIVE: DeliveryDeps = {
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  sendText: sendWhatsAppMessage,
  sendMedia: sendWhatsAppMedia,
  alert: alertAdminSystemFailure,
  now: () => new Date(),
}

export type DeliveryOutcome =
  /** No row has that Telnyx id: a person was told with what the report says. */
  | "not_found"
  /** Already recorded (Telnyx sent the report twice): nothing more to do. */
  | "duplicate"
  /** The whole channel is failing: one alert for the channel. */
  | "channel_alert"
  /** Temporary failure, resent once. */
  | "resent"
  /** Temporary failure, but the customer wrote again: the bot answers that. */
  | "left_to_bot"
  /** A person was told about this customer. */
  | "alerted"

interface SentRow {
  id: string
  contact_id: string
  body: string | null
  media_url: string | null
  team_member_id: string | null
  channel_metadata: Record<string, unknown> | null
}

export async function recordDeliveryFailure(
  supabase: AdminClient,
  event: SendFailedEvent,
  deps: Partial<DeliveryDeps> = {}
): Promise<DeliveryOutcome> {
  const d: DeliveryDeps = { ...LIVE, ...deps }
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
      await d.alert(
        known?.kind ?? UNDELIVERED_ALERT,
        `Telnyx no entregó un mensaje del CRM${who} (${codeText}) y no se encontró en la conversación. ${known?.hint ?? "Escríbele desde el celular."}`,
        { subject: event.recipient || event.telnyxId || "sin destinatario" }
      )
    }
    return "not_found"
  }

  // --- 2. Record it, once ---
  // The condition makes this the claim: a second report of the same failure
  // (Telnyx retries, or another status event) finds it already written.
  const meta = row.channel_metadata ?? {}
  const failure: DeliveryFailure = {
    code: event.code,
    title: event.title,
    detail: event.detail,
    ...(event.meta !== undefined ? { meta: event.meta } : {}),
    part: partOf(meta, event.telnyxId),
    telnyx_id: event.telnyxId,
    at: d.now().toISOString(),
  }
  const claim = await supabase
    .from("crm_interactions")
    .update({ channel_metadata: { ...meta, delivery_failed: failure } })
    .eq("id", row.id)
    .is("channel_metadata->>delivery_failed", null)
    .select("id")
  // Unwritable: still tell a person, but never resend (a second report
  // could not see this one and would resend too).
  const recorded = !claim.error && (claim.data ?? []).length > 0
  if (claim.error) {
    console.error("[Delivery] Could not record the failure:", claim.error)
  } else if (!recorded) {
    console.log("[Delivery] Failure already recorded:", event.telnyxId)
    return "duplicate"
  }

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
  const what = whatWasSent(meta, row, failure.part)
  const where = `${name} (${crmContactUrl(row.contact_id)})`

  if (known && channelWide) {
    await d.alert(known.kind, `${what} no le llegó a ${where} (${codeText}). ${known.hint}`)
    return "channel_alert"
  }

  // --- 3. A temporary failure of the bot's message: one more try ---
  const alreadyResent = !!deliveryResentOf(meta)
  let why = whyNotDelivered(event, codeText, alreadyResent)
  const answering = typeof meta.answering === "string" ? meta.answering : ""
  if (
    recorded &&
    phone &&
    TEMPORARY_CODES.includes(event.code) &&
    resendable(row, meta, failure.part, answering, alreadyResent)
  ) {
    await d.sleep(RESEND_DELAY_MS)
    const check = await stillWanted(supabase, row.contact_id, answering, phone, d.now())
    if (check.ok) {
      const via = { provider: "telnyx" as const }
      const sent =
        failure.part === "photo"
          ? await d.sendMedia(phone, "image", row.media_url as string, undefined, undefined, via)
          : await d.sendText(phone, row.body as string, via)
      if (sent.ok) {
        await markResent(supabase, row.id, meta, failure, sent, d.now())
        console.log("[Delivery] Resent after", event.code, "for", row.contact_id)
        return "resent"
      }
      why += `, y al reenviarlo tampoco salió (${sent.error ?? "sin detalle"})`
    } else if (check.reason === "newer_message") {
      // The customer wrote again: the bot answers that, and its history
      // shows this message as not received.
      console.log("[Delivery] Not resent, the customer wrote again:", row.contact_id)
      return "left_to_bot"
    } else {
      console.log("[Delivery] Not resent:", check.reason, row.contact_id)
    }
  }

  // --- 4. Tell a person about this customer ---
  await d.alert(
    known?.kind ?? UNDELIVERED_ALERT,
    `${what} no le llegó a ${where}: ${why}. ${known?.hint ?? "Escríbele desde el celular."}`,
    { subject: row.contact_id }
  )
  return "alerted"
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
    const { data, error } = await supabase
      .from("crm_interactions")
      .select("id, contact_id, body, media_url, team_member_id, channel_metadata")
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

/** Which send of the row failed: the product photo, or the message itself. */
function partOf(meta: Record<string, unknown>, telnyxId: string): DeliveryFailure["part"] {
  if (telnyxId && meta.telnyx_photo_id === telnyxId) return "photo"
  const resent = deliveryResentOf(meta)
  if (resent?.telnyx_id && resent.telnyx_id === telnyxId) return resent.part
  return "message"
}

/** Only the bot's own messages, once, and only with something to send. */
function resendable(
  row: SentRow,
  meta: Record<string, unknown>,
  part: DeliveryFailure["part"],
  answering: string,
  alreadyResent: boolean
): boolean {
  // `answering` (the customer's message it answered) is what says whether
  // the conversation moved on; a message without it is not resent.
  if (meta.ai_generated !== true || !answering || alreadyResent) return false
  return part === "photo" ? !!row.media_url : !!row.body
}

/**
 * The same last look as before the bot's first send (replyStillWanted): the
 * customer's newest message is still the one it answered, and the bot is on
 * for every copy of the customer (a person writing from the inbox or the
 * phone pauses it). Plus: the 305's window with them is still open.
 */
async function stillWanted(
  supabase: AdminClient,
  contactId: string,
  answering: string,
  phone: string,
  now: Date
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const wanted = await replyStillWanted(supabase, contactId, "whatsapp_message", answering, {
      phone,
    })
    if (!wanted.ok) return wanted
    const copies = await customerCopies(supabase, contactId, phone)
    const route = await routeForContactIds(supabase, copies, now)
    if (route.provider !== "telnyx" || !route.windowOpen) {
      return { ok: false, reason: "window_closed" }
    }
    return { ok: true }
  } catch (e) {
    console.error("[Delivery] Resend check failed:", e)
    return { ok: false, reason: "lookup_failed" }
  }
}

/**
 * The resend went out: the row is no longer "not delivered", it remembers
 * the failure it replaced, and the new id is added so a failure of the
 * resend finds the row too (and is not resent again).
 */
async function markResent(
  supabase: AdminClient,
  rowId: string,
  meta: Record<string, unknown>,
  failure: DeliveryFailure,
  sent: SendResult,
  now: Date
): Promise<void> {
  const ids = Array.isArray(meta.telnyx_ids) ? (meta.telnyx_ids as unknown[]) : []
  const resent: DeliveryResent = {
    code: failure.code,
    part: failure.part,
    at: now.toISOString(),
    ...(sent.messageId ? { telnyx_id: sent.messageId } : {}),
  }
  const next: Record<string, unknown> = {
    ...meta,
    telnyx_ids: sent.messageId ? [...ids, sent.messageId] : ids,
    delivery_resent: resent,
  }
  delete next.delivery_failed
  const { error } = await supabase
    .from("crm_interactions")
    .update({ channel_metadata: next })
    .eq("id", rowId)
  if (error) console.error("[Delivery] Resent, but the row was not updated:", error)
}

function describeCode(event: SendFailedEvent): string {
  const detail =
    event.detail && event.detail !== event.title ? ` — ${event.detail.slice(0, 200)}` : ""
  return [event.code, event.title].filter(Boolean).join(": ") + detail || "sin código"
}

function whyNotDelivered(event: SendFailedEvent, codeText: string, alreadyResent: boolean): string {
  const base =
    event.code === TELNYX_SPAM_FILTER
      ? `Telnyx bloqueó el mensaje con su filtro de spam (${codeText})`
      : `WhatsApp no lo entregó (${codeText})`
  return alreadyResent ? `${base}; ya se había reenviado una vez` : base
}

/** What the message was, for the alert. */
function whatWasSent(
  meta: Record<string, unknown>,
  row: SentRow,
  part: DeliveryFailure["part"]
): string {
  if (part === "photo") return "La foto que mandó el bot"
  if (meta.followup === true) return "El seguimiento automático del bot"
  if (meta.ai_generated === true) return "La respuesta del bot"
  if (meta.via === "admin_whatsapp_reply") return "La respuesta que mandaste desde un aviso"
  if (meta.review_request === true) return "La solicitud de reseña"
  if (meta.marketing === true) return "El mensaje de la campaña"
  if (row.team_member_id || meta.sent_by) return "El mensaje que se mandó desde el CRM"
  return "Un mensaje del CRM"
}
