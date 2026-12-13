// ---------------------------------------------------------------------------
// The alert for a customer message the CRM could not save.
//
// The webhooks answer 200 whatever happens, so Meta and Telnyx never resend
// it: the alert is what lets a person answer that customer. It must say who
// wrote, what they wrote and where to find the chat, in plain Spanish. The
// database's own error text goes to the logs, not to the shop.
//
// Each alert carries a `subject` (channel + customer): alerts are held back
// per customer, so one customer who fails over and over does not hide the
// loss of another one (see alertAdminSystemFailure).
// ---------------------------------------------------------------------------

import { alertAdminSystemFailure } from "@/lib/ai/notify-admin"
import { dbErrorSummary, type DbError } from "@/lib/contacts/identity"
import type { WhatsAppProvider } from "@/lib/integrations/whatsapp"
import { hiddenNumberName } from "@/lib/whatsapp/contact-address"
import { isWhatsAppUserId } from "@/lib/utils"

export const LOST_MESSAGE_KIND = "Mensaje perdido al guardar"

export type LossChannel = "whatsapp" | "instagram" | "messenger"

export interface LostMessage {
  channel: LossChannel
  /** What could not be saved: the customer's contact, or the message itself. */
  stage: "contact" | "message"
  /**
   * WhatsApp: the customer's address (normalized phone or hidden-number id).
   * Instagram / Messenger: the sender id (only its last four characters are
   * shown).
   */
  customerId: string
  /** The name the platform gave, if any (WhatsApp). */
  customerName?: string | null
  /** The customer's text, if any. */
  text?: string | null
  /** Kind of attachment ("audio", "image"…), when there is one. */
  mediaKind?: string | null
  /** WhatsApp only: the number it came in on. Absent means Meta (old number). */
  provider?: WhatsAppProvider
  error: DbError | null | undefined
}

const MEDIA_LABEL: Record<string, string> = {
  audio: "una nota de voz",
  image: "una foto",
  sticker: "un sticker",
  video: "un video",
  document: "un archivo",
  file: "un archivo",
}

const SNIPPET_MAX = 120

/** What the customer sent, short enough for an alert. */
export function lostMessageSnippet(text?: string | null, mediaKind?: string | null): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim()
  const media = mediaKind ? (MEDIA_LABEL[mediaKind] ?? "un adjunto") : null
  if (!clean) return media ? `(envió ${media})` : "(sin texto)"
  const cut = clean.length > SNIPPET_MAX ? `${clean.slice(0, SNIPPET_MAX - 1)}…` : clean
  return media ? `«${cut}» y ${media}` : `«${cut}»`
}

/** "…1234": enough to tell two Instagram / Messenger customers apart. */
function idTail(id: string): string {
  return `…${id.slice(-4)}`
}

/** "Ana (+57…)", "+57…", or a hidden-number customer's made-up name. */
function whatsappCustomer(address: string, name?: string | null): string {
  const shown = isWhatsAppUserId(address)
    ? Object.values(hiddenNumberName(address)).join(" ")
    : address
  const real = name?.trim()
  return real ? `${real} (${shown})` : shown
}

export function lostMessageAlert(lost: LostMessage): {
  kind: string
  detail: string
  subject: string
} {
  const what = lostMessageSnippet(lost.text, lost.mediaKind)
  const why = dbErrorSummary(lost.error)
  const saved = lost.stage === "contact" ? "su contacto" : "su mensaje"
  let detail: string
  if (lost.channel === "whatsapp") {
    const where =
      lost.provider === "telnyx"
        ? "Contéstale desde el WhatsApp de la tienda: el chat está en el celular."
        : "Llegó al número viejo del bot, que no se ve en el celular de la tienda: este aviso es la única copia. Escríbele desde el WhatsApp de la tienda."
    detail = `${whatsappCustomer(lost.customerId, lost.customerName)} escribió por WhatsApp y el CRM no guardó ${saved} (${why}). Mensaje: ${what}. ${where}`
  } else if (lost.channel === "instagram") {
    detail = `Un cliente de Instagram (id ${idTail(lost.customerId)}) escribió y el CRM no guardó ${saved} (${why}). Mensaje: ${what}. Búscalo por ese mensaje en los DM de Instagram de la tienda.`
  } else {
    detail = `Un cliente de Messenger (id ${idTail(lost.customerId)}) escribió y el CRM no guardó ${saved} (${why}). Mensaje: ${what}. Búscalo por ese mensaje en la bandeja de la página de Facebook.`
  }
  return { kind: LOST_MESSAGE_KIND, detail, subject: `${lost.channel}:${lost.customerId}` }
}

/** Send the alert (push + WhatsApp to the operators); never throws. */
export async function sendLostMessageAlert(lost: LostMessage): Promise<void> {
  const { kind, detail, subject } = lostMessageAlert(lost)
  try {
    await alertAdminSystemFailure(kind, detail, { subject })
  } catch (e) {
    console.error(`[${lost.channel}] Loss alert failed:`, e)
  }
}
