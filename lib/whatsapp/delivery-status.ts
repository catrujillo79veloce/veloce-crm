// ---------------------------------------------------------------------------
// Whether a WhatsApp message the CRM sent through Telnyx (the shop's 305)
// actually reached the customer, as stored on its row in crm_interactions.
//
// Telnyx answers "accepted" when we send and only says seconds later, in a
// webhook, that the message never arrived (its spam filter, a WhatsApp
// outage...). To match that webhook to the conversation, every send through
// Telnyx stores Telnyx's id in channel_metadata.telnyx_ids (not in
// channel_message_id: that column is unique and de-duplicates INBOUND
// messages). One row can hold two sends: the bot's text and the product
// photo after it.
//
// lib/whatsapp/delivery-failure.ts then records each failed send under its
// own Telnyx id, in channel_metadata.delivery:
//
//   { "<telnyx id>": { part, code, title, detail, meta?, at,
//                      resend_of?: "<telnyx id>",       this send WAS a resend
//                      resent?: { at, telnyx_id? } } }   this failure was resent
//
// One entry per id, so the text and the photo failing together are both
// kept, and an id already there is never handled again (Telnyx may repeat a
// report). The entries are written by SQL functions in one statement each
// (supabase/migrations/010_delivery_failures.sql): two reports arriving at
// the same time must not overwrite each other.
//
// Pure, and safe for the browser: the inbox uses the labels below.
// ---------------------------------------------------------------------------

import type { SendResult, WhatsAppProvider } from "@/lib/integrations/whatsapp"

export type DeliveryPart = "message" | "photo"

/** What Telnyx reported for one send that did not reach the customer. */
export interface DeliveryEntry {
  /** What did not arrive: the message itself, or the product photo after it. */
  part: DeliveryPart
  code: string
  title: string
  detail: string
  /** Telnyx's errors[0].meta (Meta's own error behind a 40008). */
  meta?: unknown
  /** When the CRM recorded it. */
  at: string
  /** This send was the CRM's resend of that (failed) Telnyx id. */
  resend_of?: string
  /** This failure was resent once, as Telnyx id `telnyx_id`. */
  resent?: { at: string; telnyx_id?: string }
}

/** Where one part of a message stands, all reports considered. */
export interface PartDelivery {
  /** failed: the customer does not have it. resent: it failed and was resent. */
  state: "failed" | "resent"
  code: string
  title: string
  /** Failed even after the one resend. */
  afterResend: boolean
}

/** Telnyx's internal spam filter (not Meta's). */
export const TELNYX_SPAM_FILTER = "40015"

/**
 * channel_metadata for a row whose message went out through Telnyx: Telnyx's
 * id of each send, so a later "not delivered" can find the row. The product
 * photo the bot sends after its text is kept apart, to tell which one failed.
 * Nothing for Meta's sends.
 */
export function telnyxSendMetadata(
  provider: WhatsAppProvider | null | undefined,
  message?: Pick<SendResult, "ok" | "messageId"> | null,
  photo?: Pick<SendResult, "ok" | "messageId"> | null
): Record<string, unknown> {
  if (provider !== "telnyx") return {}
  const messageId = message?.ok ? message.messageId : undefined
  const photoId = photo?.ok ? photo.messageId : undefined
  const ids = [messageId, photoId].filter((id): id is string => !!id)
  return {
    provider: "telnyx",
    ...(ids.length > 0 ? { telnyx_ids: ids } : {}),
    ...(photoId ? { telnyx_photo_id: photoId } : {}),
  }
}

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function entryOf(value: unknown): DeliveryEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const e = value as Partial<DeliveryEntry>
  const resent = e.resent && typeof e.resent === "object" ? e.resent : null
  return {
    part: e.part === "photo" ? "photo" : "message",
    code: String(e.code ?? ""),
    title: String(e.title ?? ""),
    detail: String(e.detail ?? ""),
    ...(e.meta !== undefined ? { meta: e.meta } : {}),
    at: String(e.at ?? ""),
    ...(typeof e.resend_of === "string" && e.resend_of ? { resend_of: e.resend_of } : {}),
    ...(resent
      ? {
          resent: {
            at: String(resent.at ?? ""),
            ...(typeof resent.telnyx_id === "string" && resent.telnyx_id
              ? { telnyx_id: resent.telnyx_id }
              : {}),
          },
        }
      : {}),
  }
}

/** Every failed send recorded on a row, by Telnyx id. */
export function deliveryEntriesOf(metadata: unknown): Record<string, DeliveryEntry> {
  const out: Record<string, DeliveryEntry> = {}
  for (const [id, value] of Object.entries(objectOf(objectOf(metadata).delivery))) {
    const entry = entryOf(value)
    if (entry) out[id] = entry
  }
  return out
}

/** The failed send this Telnyx id was the resend of, if it was one. */
export function resendOriginOf(metadata: unknown, telnyxId: string): string | null {
  if (!telnyxId) return null
  for (const [id, entry] of Object.entries(deliveryEntriesOf(metadata))) {
    if (entry.resent?.telnyx_id === telnyxId) return id
  }
  return null
}

/** Which part of the row a Telnyx id carried: the product photo, or the message. */
export function partOfSend(metadata: unknown, telnyxId: string): DeliveryPart {
  const meta = objectOf(metadata)
  if (telnyxId && meta.telnyx_photo_id === telnyxId) return "photo"
  const origin = resendOriginOf(meta, telnyxId)
  if (origin) return deliveryEntriesOf(meta)[origin]?.part ?? "message"
  return "message"
}

/**
 * Where the message and the photo of a row stand. A part missing from the
 * result arrived, as far as anyone knows. A failure that was resent counts as
 * failed again if the resend failed too.
 */
export function deliveryByPart(metadata: unknown): Partial<Record<DeliveryPart, PartDelivery>> {
  const entries = deliveryEntriesOf(metadata)
  const parts: Partial<Record<DeliveryPart, PartDelivery>> = {}
  const put = (part: DeliveryPart, state: PartDelivery) => {
    // Several reports for one part: "failed" wins over "resent".
    if (parts[part]?.state === "failed" && state.state !== "failed") return
    parts[part] = state
  }
  for (const entry of Object.values(entries)) {
    const origin = entry.resend_of ? entries[entry.resend_of] : undefined
    if (entry.resend_of && origin) continue // judged with its origin below
    const retry = entry.resent?.telnyx_id ? entries[entry.resent.telnyx_id] : undefined
    if (retry) {
      put(entry.part, { state: "failed", code: retry.code, title: retry.title, afterResend: true })
    } else if (entry.resent) {
      put(entry.part, { state: "resent", code: entry.code, title: entry.title, afterResend: false })
    } else {
      put(entry.part, {
        state: "failed",
        code: entry.code,
        title: entry.title,
        afterResend: !!entry.resend_of,
      })
    }
  }
  return parts
}

/** Short reason for a failure code, in plain Spanish. */
export function deliveryReason(code: string, title = ""): string {
  switch (code) {
    case TELNYX_SPAM_FILTER:
      return "bloqueado por filtro de spam de Telnyx"
    case "40008":
      return "WhatsApp no lo entregó"
    case "40047":
      return "305 restringido por spam en WhatsApp"
    case "40048":
      return "tope de mensajes de Meta"
    case "40049":
      return "demasiados mensajes seguidos a este cliente"
    default:
      return title || "falla de entrega"
  }
}

export interface DeliveryLabel {
  tone: "failed" | "resent"
  text: string
}

/**
 * What the inbox shows under an outbound bubble, one line per part (the
 * message first): in red what did not arrive, in grey what failed once and
 * was resent. Empty when nothing failed.
 */
export function deliveryStatusLabels(metadata: unknown): DeliveryLabel[] {
  const parts = deliveryByPart(metadata)
  const labels: DeliveryLabel[] = []
  for (const part of ["message", "photo"] as const) {
    const p = parts[part]
    if (!p) continue
    if (p.state === "failed") {
      const what = part === "photo" ? "Foto no entregada" : "No entregado"
      const code = p.code ? `${p.code} ` : ""
      const again = p.afterResend ? " (también falló el reenvío)" : ""
      labels.push({ tone: "failed", text: `${what} · ${code}${deliveryReason(p.code, p.title)}${again}` })
    } else {
      const what = part === "photo" ? "Foto reenviada" : "Reenviado"
      labels.push({
        tone: "resent",
        text: `${what} tras una falla de entrega${p.code ? ` (${p.code})` : ""}`,
      })
    }
  }
  return labels
}
