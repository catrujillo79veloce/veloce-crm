// ---------------------------------------------------------------------------
// Whether a WhatsApp message the CRM sent through Telnyx (the shop's 305)
// actually reached the customer, as stored on its row in crm_interactions.
//
// Telnyx answers "accepted" when we send and only says seconds later, in a
// webhook, that the message never arrived (its spam filter, a WhatsApp
// outage...). To match that webhook to the conversation, every send through
// Telnyx stores Telnyx's id in channel_metadata.telnyx_ids (not in
// channel_message_id: that column is unique and de-duplicates INBOUND
// messages). lib/whatsapp/delivery-failure.ts then writes
// channel_metadata.delivery_failed on the row.
//
// Pure, and safe for the browser: the inbox uses the labels below.
// ---------------------------------------------------------------------------

import type { SendResult, WhatsAppProvider } from "@/lib/integrations/whatsapp"

/** What Telnyx reported for a message that did not reach the customer. */
export interface DeliveryFailure {
  code: string
  title: string
  detail: string
  /** Telnyx's errors[0].meta (Meta's own error behind a 40008). */
  meta?: unknown
  /** What did not arrive: the message itself, or the product photo after it. */
  part: "message" | "photo"
  telnyx_id: string
  at: string
}

/** A failure the CRM resent once, and the send that replaced it. */
export interface DeliveryResent {
  code: string
  part: "message" | "photo"
  at: string
  telnyx_id?: string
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

function metaObject(metadata: unknown): Record<string, unknown> {
  return metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {}
}

/** The failure stored on a row, or null when nothing failed (as far as we know). */
export function deliveryFailureOf(metadata: unknown): DeliveryFailure | null {
  const failure = metaObject(metadata).delivery_failed
  if (!failure || typeof failure !== "object") return null
  const f = failure as Partial<DeliveryFailure>
  return {
    code: String(f.code ?? ""),
    title: String(f.title ?? ""),
    detail: String(f.detail ?? ""),
    ...(f.meta !== undefined ? { meta: f.meta } : {}),
    part: f.part === "photo" ? "photo" : "message",
    telnyx_id: String(f.telnyx_id ?? ""),
    at: String(f.at ?? ""),
  }
}

/** The resend recorded on a row, if it was resent after a failure. */
export function deliveryResentOf(metadata: unknown): DeliveryResent | null {
  const resent = metaObject(metadata).delivery_resent
  if (!resent || typeof resent !== "object") return null
  const r = resent as Partial<DeliveryResent>
  return {
    code: String(r.code ?? ""),
    part: r.part === "photo" ? "photo" : "message",
    at: String(r.at ?? ""),
    ...(typeof r.telnyx_id === "string" ? { telnyx_id: r.telnyx_id } : {}),
  }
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

/**
 * What the inbox shows under an outbound bubble: in red when it did not
 * arrive, in grey when it failed once and was resent. Null otherwise.
 */
export function deliveryStatusLabel(
  metadata: unknown
): { tone: "failed" | "resent"; text: string } | null {
  const failure = deliveryFailureOf(metadata)
  if (failure) {
    const what = failure.part === "photo" ? "Foto no entregada" : "No entregado"
    const code = failure.code ? `${failure.code} ` : ""
    return { tone: "failed", text: `${what} · ${code}${deliveryReason(failure.code, failure.title)}` }
  }
  const resent = deliveryResentOf(metadata)
  if (resent) {
    const what = resent.part === "photo" ? "Foto reenviada" : "Reenviado"
    return {
      tone: "resent",
      text: `${what} tras una falla de entrega${resent.code ? ` (${resent.code})` : ""}`,
    }
  }
  return null
}
