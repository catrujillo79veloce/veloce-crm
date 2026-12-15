// ---------------------------------------------------------------------------
// Human hand-off without opening the CRM.
//
// Two halves of one loop:
//
//   1. When the bot cannot fully answer (stock of a specific size, a payment
//      to confirm, a question the catalog does not cover) it ends its reply
//      with [ASESOR: motivo]. We strip the marker and ping the operator on
//      WhatsApp with the customer's question.
//
//   2. The operator answers by REPLYING to that ping in WhatsApp (swipe on
//      the alert and type). We look up which customer the alert was about and
//      forward the text to them on their own channel — WhatsApp, Instagram or
//      Messenger.
//
// Every ping we send to the operator is recorded in crm_admin_alerts
// (WhatsApp message id → contact), which is what makes step 2 possible.
// ---------------------------------------------------------------------------

import { sendWhatsAppMessage } from "@/lib/integrations/whatsapp"
import { sendInstagramMessage } from "@/lib/integrations/instagram"
import { sendFacebookMessage } from "@/lib/integrations/facebook"
import { sendPush } from "@/lib/push/send"
import { createAdminClient } from "@/lib/supabase/admin"
import { isOperatorPhone, sendToOperators } from "@/lib/ai/operators"
import { pauseAIForContact } from "@/lib/ai/should-reply"
import {
  routeForContactIds,
  samePhoneContactIds,
  type WhatsAppRoute,
} from "@/lib/whatsapp/customer-route"
import { telnyxSendMetadata } from "@/lib/whatsapp/delivery-status"
import { isWhatsAppUserId } from "@/lib/utils"

type AdminClient = ReturnType<typeof createAdminClient>
export type AlertChannel = "whatsapp" | "instagram" | "facebook"
export type AlertKind = "message" | "hot" | "advisor"


/** Appended to every operator ping so the reply shortcut is discoverable. */
export const REPLY_HINT =
  "↩️ Responde a ESTE mensaje (deslízalo y escribe) y se lo envío al cliente."

/**
 * Lines that let the operator reach a WhatsApp customer straight from the
 * alert: the number and a link that opens the chat in the operator's own
 * WhatsApp. Empty for Instagram / Messenger, where there is no phone.
 */
export function customerContactLines(phone?: string | null): string {
  const digits = (phone ?? "").replace(/\D/g, "")
  // WhatsApp's id for a customer who hides their number (also its old
  // digits-only form, past 15 digits): no phone to show or wa.me to open.
  if (isWhatsAppUserId(phone ?? "") || digits.length > 15) {
    return "📱 Número oculto en WhatsApp: contéstale desde el CRM o desde el chat del celular de la tienda.\n"
  }
  if (digits.length < 8) return ""
  return `📱 Celular: +${digits}\n💬 Escribirle desde tu WhatsApp: https://wa.me/${digits}\n`
}

/** Do not ask for an asesor twice for the same customer within this window. */
const ADVISOR_DEBOUNCE_MINUTES = 10

const ADVISOR_MARKER = /\[ASESOR:?\s*([^\]]*)\]/gi

const CHANNEL_LABEL: Record<AlertChannel, string> = {
  whatsapp: "💬 WhatsApp",
  instagram: "📸 Instagram",
  facebook: "💙 Messenger",
}

const INTERACTION_TYPE: Record<AlertChannel, string> = {
  whatsapp: "whatsapp_message",
  instagram: "instagram_message",
  facebook: "facebook_message",
}

// ---------------------------------------------------------------------------
// 1. The [ASESOR: ...] marker
// ---------------------------------------------------------------------------

export interface AdvisorRequest {
  /** The reply with the marker removed — what the customer reads. */
  text: string
  /** Why a human is needed, or null when the bot did not ask for one. */
  reason: string | null
}

/** Split a bot reply into the customer-facing text and the hand-off reason. */
export function extractAdvisorRequest(reply: string): AdvisorRequest {
  let reason: string | null = null
  let found = false

  const stripped = reply.replace(ADVISOR_MARKER, (_match, why: string) => {
    found = true
    const candidate = String(why ?? "").trim()
    if (!reason && candidate) reason = candidate
    return ""
  })

  const text = stripped
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  // A bare [ASESOR] still means "get a human".
  if (found && !reason) reason = "El cliente necesita un asesor"
  return { text, reason }
}

// ---------------------------------------------------------------------------
// Alert bookkeeping
// ---------------------------------------------------------------------------

/**
 * Remember which contact an operator ping was about, keyed by the WhatsApp
 * message id of the ping. Best-effort: a failure here only costs the reply
 * shortcut for that one alert, so it never throws.
 */
/** Record every copy of one alert (it goes to several operator phones). */
export async function recordAdminAlerts(params: {
  messageIds: string[]
  contactId: string
  channel: AlertChannel
  kind: AlertKind
}): Promise<void> {
  for (const messageId of params.messageIds) {
    await recordAdminAlert({ ...params, messageId })
  }
}

export async function recordAdminAlert(params: {
  messageId: string | undefined
  contactId: string
  channel: AlertChannel
  kind: AlertKind
}): Promise<void> {
  if (!params.messageId) return
  try {
    const supabase = createAdminClient()
    const { error } = await supabase.from("crm_admin_alerts").insert({
      wa_message_id: params.messageId,
      contact_id: params.contactId,
      channel: params.channel,
      kind: params.kind,
    })
    if (error) console.error("[AdminAlerts] Could not record alert:", error)
  } catch (e) {
    console.error("[AdminAlerts] Record threw:", e)
  }
}

// ---------------------------------------------------------------------------
// Ping the operator: "the bot needs you"
// ---------------------------------------------------------------------------

export async function sendAdvisorAlert(params: {
  supabase: AdminClient
  contactId: string
  contactName: string
  channel: AlertChannel
  /** Why the bot wants a human (from the marker). */
  reason: string
  /** What the customer just wrote. */
  customerMessage: string
  /** WhatsApp number of the customer, when the channel has one. */
  customerPhone?: string | null
}): Promise<boolean> {
  const { supabase, contactId, contactName, channel, reason, customerMessage } =
    params
  const contactLines = customerContactLines(params.customerPhone)

  // One request per customer per window: a customer who keeps asking the
  // same thing should not produce a ping per message.
  const since = new Date(
    Date.now() - ADVISOR_DEBOUNCE_MINUTES * 60_000
  ).toISOString()
  const { data: recent } = await supabase
    .from("crm_admin_alerts")
    .select("wa_message_id")
    .eq("contact_id", contactId)
    .eq("kind", "advisor")
    .gte("created_at", since)
    .limit(1)
  if (recent && recent.length > 0) return false

  const preview =
    customerMessage.length > 300
      ? customerMessage.slice(0, 300) + "..."
      : customerMessage

  const alert = `🙋 *El bot necesita un asesor*

${CHANNEL_LABEL[channel]}
👤 *${contactName}*
💬 Cliente: "${preview}"
❓ Falta: ${reason}

${contactLines}${REPLY_HINT}`

  const [push, wa] = await Promise.allSettled([
    sendPush({
      title: `🙋 ${contactName} necesita un asesor`,
      body: reason.slice(0, 160),
      url: "/inbox",
      tag: `advisor-${contactId}`,
      urgency: "high",
    }),
    sendToOperators(alert),
  ])

  if (push.status === "rejected") {
    console.error("[AdvisorAlert] Push failed:", push.reason)
  }
  if (wa.status === "rejected" || !wa.value.ok) {
    console.error(
      "[AdvisorAlert] WhatsApp ping failed:",
      wa.status === "rejected" ? wa.reason : wa.value.error
    )
    return false
  }

  await recordAdminAlerts({
    messageIds: wa.value.messageIds,
    contactId,
    channel,
    kind: "advisor",
  })
  return true
}

// ---------------------------------------------------------------------------
// 2. The operator replies to a ping → forward it to the customer
// ---------------------------------------------------------------------------

/** True when this WhatsApp sender is the operator. */
export async function isAdminPhone(phone: string): Promise<boolean> {
  return isOperatorPhone(phone)
}

/**
 * Handle a WhatsApp message from the operator that quotes one of our pings.
 *
 * Returns true when the message was a reply to a known alert (and therefore
 * fully handled here — forwarded, or refused with an explanation). Returns
 * false when it quotes nothing we know, so the caller treats it like any
 * other inbound message.
 */
export async function handleAdminReply(params: {
  supabase: AdminClient
  /** WhatsApp id of the operator's message (for de-duplication). */
  messageId: string
  /** Id of the message the operator replied to. */
  quotedMessageId: string
  text: string
  hasMedia: boolean
  /** Phone the operator replied from: confirmations go back there. */
  operatorPhone: string
  /** Tests pass a stand-in; normally the real WhatsApp sender. */
  sendWhatsApp?: typeof sendWhatsAppMessage
}): Promise<boolean> {
  const { supabase, messageId, quotedMessageId, text, hasMedia } = params
  const ADMIN_PHONE = params.operatorPhone
  const sendWhatsApp = params.sendWhatsApp ?? sendWhatsAppMessage

  const { data: alert, error: alertError } = await supabase
    .from("crm_admin_alerts")
    .select("contact_id, channel")
    .eq("wa_message_id", quotedMessageId)
    .maybeSingle()

  if (alertError) {
    console.error("[AdminReply] Alert lookup failed:", alertError)
    return false
  }
  if (!alert) return false

  const channel = alert.channel as AlertChannel
  const contactId = alert.contact_id as string
  const body = text.trim()

  if (!body) {
    await sendWhatsApp(
      ADMIN_PHONE,
      hasMedia
        ? "⚠️ Por ahora solo puedo reenviar texto. Escribe la respuesta respondiendo a la alerta, o envía la foto o el audio desde el CRM."
        : "⚠️ No recibí texto para reenviar."
    )
    return true
  }

  const { data: contact } = await supabase
    .from("crm_contacts")
    .select("first_name, last_name, whatsapp_phone, instagram_id, facebook_id")
    .eq("id", contactId)
    .maybeSingle()

  const recipient =
    channel === "whatsapp"
      ? contact?.whatsapp_phone
      : channel === "instagram"
        ? contact?.instagram_id
        : contact?.facebook_id
  const name =
    [contact?.first_name, contact?.last_name].filter(Boolean).join(" ") ||
    "el cliente"

  if (!contact || !recipient) {
    await sendWhatsApp(
      ADMIN_PHONE,
      "⚠️ No encontré a ese cliente o no tiene ese canal registrado. Respóndele desde el CRM."
    )
    return true
  }

  // WhatsApp: answer from the number the customer is talking to (the 305 or
  // the old one). The other number has no window with them: its message
  // would be accepted, never delivered, and we would still say "✅ Enviado".
  let route: WhatsAppRoute | null = null
  // Every contact of this customer (a WhatsApp customer can be saved twice).
  let copies = [contactId]
  if (channel === "whatsapp") {
    try {
      copies = await samePhoneContactIds(supabase, {
        id: contactId,
        whatsapp_phone: String(recipient),
      })
      route = await routeForContactIds(supabase, copies)
    } catch (e) {
      console.error("[AdminReply] Route lookup failed:", e)
      await sendWhatsApp(
        ADMIN_PHONE,
        "⚠️ No pude revisar por cuál número escribe ese cliente, así que NO lo envié. Respóndele desde el CRM o desde el celular de la tienda."
      )
      return true
    }
    if (!route.windowOpen) {
      await sendWhatsApp(
        ADMIN_PHONE,
        `⚠️ No lo envié: ${name} lleva más de 24 horas sin escribir por WhatsApp, y WhatsApp no deja mandarle mensajes libres. Escríbele desde el celular de la tienda.`
      )
      return true
    }
  }

  // Claim the message BEFORE sending. Meta retries webhooks, and the unique
  // index on channel_message_id makes the second attempt fail right here
  // instead of sending the customer the same answer twice.
  const claimMetadata = {
    human_reply: true,
    via: "admin_whatsapp_reply",
    ...(route ? { provider: route.provider } : {}),
  }
  const { data: claimed, error: claimError } = await supabase
    .from("crm_interactions")
    .insert({
      contact_id: contactId,
      type: INTERACTION_TYPE[channel],
      direction: "outbound",
      body,
      channel_message_id: `admin-reply:${messageId}`,
      channel_metadata: claimMetadata,
      occurred_at: new Date().toISOString(),
    })
    .select("id")
    .single()

  if (claimError) {
    if (claimError.code === "23505") return true // already forwarded
    console.error("[AdminReply] Could not save the reply:", claimError)
    await sendWhatsApp(
      ADMIN_PHONE,
      "⚠️ No pude guardar tu respuesta, así que NO la envié. Inténtalo de nuevo o responde desde el CRM."
    )
    return true
  }

  const sent =
    route
      ? await sendWhatsApp(String(recipient), body, { provider: route.provider })
      : channel === "instagram"
        ? await sendInstagramMessage(String(recipient), body, { humanAgent: true })
        : await sendFacebookMessage(String(recipient), body, { humanAgent: true })

  if (!sent.ok) {
    // Nothing reached the customer: remove the claimed row so the thread
    // does not show a message that was never delivered.
    await supabase.from("crm_interactions").delete().eq("id", claimed.id)
    await sendWhatsApp(
      ADMIN_PHONE,
      `⚠️ No se pudo enviar a ${name}: ${sent.error ?? "error desconocido"}`
    )
    return true
  }

  // Telnyx's id on the row, so a later "not delivered" from the 305 marks it
  // and tells the operator (lib/whatsapp/delivery-failure.ts).
  const sentIds = route ? telnyxSendMetadata(route.provider, sent) : {}
  if ("telnyx_ids" in sentIds) {
    const { error: idError } = await supabase
      .from("crm_interactions")
      .update({ channel_metadata: { ...claimMetadata, ...sentIds } })
      .eq("id", claimed.id)
    if (idError) console.error("[AdminReply] Could not store Telnyx's id:", idError)
  }

  // A person is answering now: pause the bot on every copy of the customer,
  // as a message from the inbox or the shop phone does, so it does not talk
  // over the operator when the customer writes back.
  await Promise.all(
    copies.map((id) =>
      pauseAIForContact(supabase, id).catch((e) =>
        console.error(`[AdminReply] AI pause failed for ${id}:`, e)
      )
    )
  )

  await sendWhatsApp(
    ADMIN_PHONE,
    `✅ Enviado a ${name} por ${CHANNEL_LABEL[channel]}.`
  )
  console.log(`[AdminReply] Forwarded operator reply to ${contactId} (${channel})`)
  return true
}
