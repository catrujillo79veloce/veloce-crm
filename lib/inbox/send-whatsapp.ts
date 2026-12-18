// ---------------------------------------------------------------------------
// A WhatsApp message typed (or recorded) in the CRM inbox.
//
// It goes out on the number the customer is talking to (the shop's 305 or the
// old one: lib/whatsapp/customer-route.ts), only while that number's 24-hour
// window is open, and it pauses the bot on every contact of that phone — a
// customer saved twice must not have the bot answering on the other copy
// while a person is writing to them.
// ---------------------------------------------------------------------------

import { pauseAIForContact } from "@/lib/ai/should-reply"
import {
  sendWhatsAppMedia,
  sendWhatsAppMessage,
  type WhatsAppProvider,
} from "@/lib/integrations/whatsapp"
import type { createAdminClient } from "@/lib/supabase/admin"
import { routeForContactIds, samePhoneContactIds } from "@/lib/whatsapp/customer-route"
import { telnyxSendMetadata } from "@/lib/whatsapp/delivery-status"

type AdminClient = ReturnType<typeof createAdminClient>

export type InboxMediaKind = "image" | "video" | "audio" | "document"

export interface InboxWhatsAppMessage {
  contact: { id: string; whatsapp_phone: string }
  teamMemberId: string
  text: string
  media?: { url: string; kind: InboxMediaKind; mime?: string | null; filename?: string }
}

export type InboxWhatsAppResult =
  | { ok: true; provider: WhatsAppProvider }
  | { ok: false; status: number; error: string; errorCode?: string | number }

export interface InboxWhatsAppDeps {
  /** Reads every copy of the customer and pauses the bot (bypasses RLS). */
  admin: AdminClient
  /** Saves the message as the signed-in team member. */
  db: AdminClient
  sendText?: typeof sendWhatsAppMessage
  sendMedia?: typeof sendWhatsAppMedia
}

export const WINDOW_CLOSED_MESSAGE =
  "Este cliente lleva más de 24 horas sin escribir por WhatsApp, así que WhatsApp no deja mandarle mensajes desde el CRM. Escríbele desde el celular de la tienda."

export async function sendInboxWhatsApp(
  deps: InboxWhatsAppDeps,
  message: InboxWhatsAppMessage
): Promise<InboxWhatsAppResult> {
  const { admin, db } = deps
  const sendText = deps.sendText ?? sendWhatsAppMessage
  const sendMedia = deps.sendMedia ?? sendWhatsAppMedia
  const { contact, teamMemberId, text, media } = message

  // --- Which number: the one this customer is talking to (305 or old) ---
  let contactIds: string[]
  let route
  try {
    contactIds = await samePhoneContactIds(admin, contact)
    route = await routeForContactIds(admin, contactIds)
  } catch (e) {
    console.error("[WhatsApp Send] Route lookup failed:", e)
    return {
      ok: false,
      status: 500,
      error:
        "No se pudo revisar por cuál número escribe este cliente. No se envió nada; intenta de nuevo.",
    }
  }
  if (!route.windowOpen) {
    // Neither number may send free text now: WhatsApp would accept it and
    // never deliver it. The shop's phone app has no such limit.
    return { ok: false, status: 409, error: WINDOW_CLOSED_MESSAGE, errorCode: "window_closed" }
  }

  // --- Send (media or text) ---
  const phone = contact.whatsapp_phone.replace("+", "")
  const via = { provider: route.provider }

  const save = async (
    body: string,
    withMedia: InboxWhatsAppMessage["media"] | null,
    sent: Awaited<ReturnType<typeof sendText>>
  ): Promise<void> => {
    const { error: saveError } = await db.from("crm_interactions").insert({
      contact_id: contact.id,
      type: "whatsapp_message",
      direction: "outbound",
      subject: null,
      body,
      media_url: withMedia?.url ?? null,
      media_type: withMedia ? withMedia.kind : null,
      media_mime: withMedia ? (withMedia.mime ?? null) : null,
      team_member_id: teamMemberId,
      channel_metadata: {
        phone: contact.whatsapp_phone,
        sent_by: teamMemberId,
        provider: route.provider,
        // So a later "not delivered" from Telnyx marks this message.
        ...telnyxSendMetadata(route.provider, sent),
      },
      occurred_at: new Date().toISOString(),
    })
    if (saveError) {
      // The message was sent, so this is still a success for the person.
      console.error("[WhatsApp Send] Interaction creation failed:", saveError)
    }
  }

  // A voice note carries no caption: WhatsApp has no such field for audio, so
  // both Meta and Telnyx drop whatever was typed with it — and the CRM used to
  // save those words anyway, which left the operator reading in the thread
  // something the customer never received. Send them as their own message, the
  // way the phone app does it. Text first: if it fails nothing else has gone
  // out yet, so trying again is clean.
  const typed = text.trim()
  const textGoesSeparately = !!media && media.kind === "audio" && typed.length > 0
  if (textGoesSeparately) {
    const textResult = await sendText(phone, text, via)
    if (!textResult.ok) {
      return {
        ok: false,
        status: 502,
        error: textResult.error ?? "Error al enviar el mensaje por WhatsApp",
        errorCode: textResult.errorCode,
      }
    }
    await save(text, null, textResult)
  }

  const result = media
    ? await sendMedia(
        phone,
        media.kind,
        media.url,
        textGoesSeparately ? undefined : typed || undefined,
        media.filename,
        via
      )
    : await sendText(phone, text, via)

  if (!result.ok) {
    const failed = result.error ?? "Error al enviar el mensaje por WhatsApp"
    return {
      ok: false,
      status: 502,
      error: textGoesSeparately ? `El texto sí salió, pero el audio no: ${failed}` : failed,
      errorCode: result.errorCode,
    }
  }

  await save(textGoesSeparately ? "" : text, media ?? null, result)

  // --- A person is writing: pause the bot on every copy of this customer ---
  await Promise.all(
    contactIds.map((id) =>
      pauseAIForContact(admin, id).catch((e) =>
        console.error(`[WhatsApp Send] AI pause failed for ${id}:`, e)
      )
    )
  )

  return { ok: true, provider: route.provider }
}
