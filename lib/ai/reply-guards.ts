// Small guards run around the bot's reply in every channel webhook.

import type { createAdminClient } from "@/lib/supabase/admin"
import { shouldAIReply } from "@/lib/ai/should-reply"
import { transcribeAudio } from "@/lib/ai/transcribe"

type Admin = ReturnType<typeof createAdminClient>

/**
 * Transcribe voice notes the TEAM sent from the inbox that have no
 * transcription yet, so the bot can read what the asesor told the customer
 * before it answers. Done lazily here (when the customer writes back) rather
 * than on send, so sending a voice note stays instant.
 */
export async function transcribeOutboundAudios(
  supabase: Admin,
  contactId: string,
  type: string
): Promise<void> {
  try {
    const { data: rows, error } = await supabase
      .from("crm_interactions")
      .select("id, media_url, media_mime")
      .eq("contact_id", contactId)
      .eq("type", type)
      .eq("direction", "outbound")
      .eq("media_type", "audio")
      .is("transcription", null)
      .not("media_url", "is", null)
      .order("occurred_at", { ascending: false })
      .limit(3)
    if (error || !rows?.length) return

    await Promise.all(
      rows.map(async (row) => {
        const text = await transcribeAudio({
          audioUrl: row.media_url as string,
          mime: (row.media_mime as string) || "audio/mp4",
        })
        if (!text) return
        const { error: upErr } = await supabase
          .from("crm_interactions")
          .update({ transcription: text })
          .eq("id", row.id)
        if (upErr) console.error("[ReplyGuards] Transcription save failed:", upErr)
      })
    )
  } catch (e) {
    console.error("[ReplyGuards] Outbound transcription failed:", e)
  }
}

/**
 * True when `messageId` is still the customer's newest message.
 *
 * Customers often send two or three messages in a row. Each one triggers its
 * own bot run, and without this check each run answered — two replies landing
 * on top of each other. Only the run for the newest message replies; it already
 * has the earlier ones in its history. On a lookup error we answer anyway:
 * a double reply is better than none.
 */
export async function isLatestInbound(
  supabase: Admin,
  contactId: string,
  type: string,
  messageId: string | null | undefined
): Promise<boolean> {
  if (!messageId) return true
  const { data, error } = await supabase
    .from("crm_interactions")
    .select("channel_message_id, body, media_type")
    .eq("contact_id", contactId)
    .eq("type", type)
    .eq("direction", "inbound")
    .order("occurred_at", { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error || !data) return true
  if (!data.channel_message_id || data.channel_message_id === messageId) return true
  // A newer message exists. Leave the reply to its run only if that run has
  // something to answer (text, voice note or photo); a trailing sticker or
  // reaction would otherwise leave the customer with no reply at all.
  const answerable =
    !!data.body || data.media_type === "audio" || data.media_type === "image"
  return !answerable
}

/**
 * Last look once the reply is written, right before anything goes out.
 *
 * Writing it takes ~10 s (up to ~40 s with a photo). Meanwhile the customer
 * may have written again (the newer run answers instead), or someone at the
 * shop may have answered from the phone or the inbox, or the bot may have been
 * switched off. The pause was checked before writing; check it again so the
 * bot's reply never lands on top of a person's.
 */
export async function replyStillWanted(
  supabase: Admin,
  contactId: string,
  type: string,
  messageId: string | null | undefined
): Promise<{ ok: boolean; reason?: string }> {
  if (!(await isLatestInbound(supabase, contactId, type, messageId))) {
    return { ok: false, reason: "newer_message" }
  }
  return shouldAIReply(supabase, contactId)
}
