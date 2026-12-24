// Small guards run around the bot's reply in every channel webhook.

import type { createAdminClient } from "@/lib/supabase/admin"
import { shouldAIReply } from "@/lib/ai/should-reply"
import { transcribeAudio } from "@/lib/ai/transcribe"
import { samePhoneContactIds } from "@/lib/whatsapp/customer-route"

type Admin = ReturnType<typeof createAdminClient>

/**
 * Transcribe voice notes the TEAM sent from the inbox that have no
 * transcription yet, so the bot can read what the asesor told the customer
 * before it answers. Done lazily here (when the customer writes back) rather
 * than on send, so sending a voice note stays instant.
 *
 * `contactIds`: every copy of the customer on WhatsApp, since the bot reads
 * the history of all of them.
 */
export async function transcribeOutboundAudios(
  supabase: Admin,
  contactIds: string | string[],
  type: string
): Promise<void> {
  const ids = Array.isArray(contactIds) ? contactIds : [contactIds]
  if (ids.length === 0) return
  try {
    const { data: rows, error } = await supabase
      .from("crm_interactions")
      .select("id, media_url, media_mime")
      .in("contact_id", ids)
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
 * Every contact of one WhatsApp customer: this one first, then the copies
 * with the same phone. Two first messages a second or two apart run in
 * parallel, neither finds the contact, and each creates one; whatever the bot
 * decides must hold for the customer, not for one copy. Never throws: on a
 * lookup error it is just this contact, as before copies were considered.
 */
export async function customerCopies(
  supabase: Admin,
  contactId: string,
  phone: string | null | undefined
): Promise<string[]> {
  if (!phone) return [contactId]
  try {
    return await samePhoneContactIds(supabase, { id: contactId, whatsapp_phone: phone })
  } catch (e) {
    console.error("[ReplyGuards] Copy lookup failed, using one contact:", e)
    return [contactId]
  }
}

/** shouldAIReply on every copy of the customer: the first "no" decides. */
export async function shouldAIReplyToAll(
  supabase: Admin,
  contactIds: string[]
): Promise<{ ok: boolean; reason?: string }> {
  for (const id of contactIds) {
    const gate = await shouldAIReply(supabase, id)
    if (!gate.ok) return gate
  }
  return { ok: true }
}

/**
 * True when `messageId` is still the customer's newest message.
 *
 * Customers often send two or three messages in a row. Each one triggers its
 * own bot run, and without this check each run answered — two replies landing
 * on top of each other. Only the run for the newest message replies; it already
 * has the earlier ones in its history. On a lookup error we answer anyway:
 * a double reply is better than none.
 *
 * `contactIds`: every copy of the customer (customerCopies), so two messages
 * saved on two copies still get one reply.
 */
export async function isLatestInbound(
  supabase: Admin,
  contactIds: string | string[],
  type: string,
  messageId: string | null | undefined
): Promise<boolean> {
  if (!messageId) return true
  const ids = Array.isArray(contactIds) ? contactIds : [contactIds]
  const { data, error } = await supabase
    .from("crm_interactions")
    .select("channel_message_id, body, media_type, occurred_at")
    .in("contact_id", ids)
    .eq("type", type)
    .eq("direction", "inbound")
    .order("occurred_at", { ascending: false })
    .limit(20)
  if (error || !data?.length) return true
  const rows = data as InboundRow[]
  const newest = newestMessage(rows)
  if (!newest.channel_message_id) return true
  // The newest message's run answers, unless it is something the bot cannot
  // answer (a video, sticker or reaction) sent together with something it can
  // (a text, voice note or photo in the last minute): then the run of the
  // newest of those answers instead. Exactly one run replies to a burst.
  // Until 24-dic every earlier run answered when the burst ended in a video,
  // so 3 photos + a video got 3 replies.
  let target = newest
  if (!isAnswerable(newest)) {
    const since = Date.parse(newest.occurred_at) - BURST_MS
    const answerable = rows.filter((r) => isAnswerable(r) && Date.parse(r.occurred_at) >= since)
    if (answerable.length > 0) target = newestMessage(answerable)
  }
  return !target.channel_message_id || target.channel_message_id === messageId
}

/** Messages this close to the newest one count as the same burst. */
const BURST_MS = 60_000

function isAnswerable(row: InboundRow): boolean {
  return !!row.body || row.media_type === "audio" || row.media_type === "image"
}

interface InboundRow {
  channel_message_id: string | null
  body: string | null
  media_type: string | null
  occurred_at: string
}

/**
 * The newest of rows sorted newest first. WhatsApp times have one-second
 * precision, so two messages can tie: every run must then pick the same one,
 * or both would answer (or neither). Ties go to the highest message id.
 */
function newestMessage(rows: InboundRow[]): InboundRow {
  const top = Date.parse(rows[0].occurred_at)
  return rows
    .filter((r) => Date.parse(r.occurred_at) === top)
    .reduce((a, b) => (String(b.channel_message_id ?? "") > String(a.channel_message_id ?? "") ? b : a))
}

/**
 * Last look once the reply is written, right before anything goes out.
 *
 * Writing it takes ~10 s (up to ~40 s with a photo). Meanwhile the customer
 * may have written again (the newer run answers instead), or someone at the
 * shop may have answered from the phone or the inbox, or the bot may have been
 * switched off. The pause was checked before writing; check it again so the
 * bot's reply never lands on top of a person's.
 *
 * With `phone` (WhatsApp), every copy of the customer counts: their newest
 * message on any copy, and the pause on each copy. The copies are looked up
 * now, not when the run started: a copy created by a parallel first message
 * may not have existed then.
 */
export async function replyStillWanted(
  supabase: Admin,
  contactId: string,
  type: string,
  messageId: string | null | undefined,
  opts: { phone?: string | null } = {}
): Promise<{ ok: boolean; reason?: string }> {
  const ids = await customerCopies(supabase, contactId, opts.phone)
  if (!(await isLatestInbound(supabase, ids, type, messageId))) {
    return { ok: false, reason: "newer_message" }
  }
  return shouldAIReplyToAll(supabase, ids)
}
