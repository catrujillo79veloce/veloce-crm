// ---------------------------------------------------------------------------
// Messages the team sends from the WhatsApp Business app.
//
// With coexistence, people at the shop keep answering customers from the
// phone. Each of those messages arrives here as an "echo". Two things follow:
//
//   1. It is saved in the conversation, so the CRM thread and the bot's
//      history show what the customer was actually told.
//   2. The bot steps back for that customer (the same takeover rule as a
//      reply from the CRM inbox), so it never talks over a person.
// ---------------------------------------------------------------------------

import { isAdminPhone } from "@/lib/ai/escalation"
import { pauseAIForContact } from "@/lib/ai/should-reply"
import type { BusinessAppEcho } from "@/lib/integrations/telnyx"
import type { createAdminClient } from "@/lib/supabase/admin"
import { normalizePhone } from "@/lib/utils"
import { findWhatsAppContact } from "@/lib/whatsapp/contact-address"

type AdminClient = ReturnType<typeof createAdminClient>

export async function processBusinessAppEcho(
  supabase: AdminClient,
  echo: BusinessAppEcho
): Promise<"saved" | "duplicate" | "unknown_contact" | "skipped"> {
  // The operator's own chat with the shop number is not a customer thread.
  if (await isAdminPhone(echo.to)) return "skipped"

  // Same lookup as the inbound webhook, so a customer who hides their number
  // (WhatsApp user id instead of a phone) is found here too.
  const contactId = await findWhatsAppContact(supabase, normalizePhone(echo.to))

  // Someone the CRM has never seen (a supplier, a friend): nothing to track.
  if (!contactId) return "unknown_contact"

  const { error } = await supabase.from("crm_interactions").insert({
    contact_id: contactId,
    type: "whatsapp_message",
    direction: "outbound",
    body: echo.text,
    channel_message_id: `echo:${echo.messageId}`,
    channel_metadata: {
      human_reply: true,
      via: "whatsapp_business_app",
      provider: "telnyx",
    },
    occurred_at: echo.occurredAt,
  })

  if (error) {
    if (error.code === "23505") return "duplicate"
    console.error("[Echo] Could not save the message:", error)
    return "skipped"
  }

  await pauseAIForContact(supabase, contactId)
  return "saved"
}
