// ---------------------------------------------------------------------------
// AI reply gate — decides whether the bot should auto-respond
//
// Two signals:
//   1. Global pause flag in crm_app_settings (Carlos turns this on when he's
//      at the store attending in person and wants ALL bot replies off).
//   2. Per-contact ai_enabled flag (auto-set to false when a team member
//      sends an outbound message from the CRM inbox — "AI takeover"), which
//      now EXPIRES after TAKEOVER_EXPIRY_MINUTES of no human activity.
//
// The function is called inside each webhook AFTER the inbound is saved
// and BEFORE generateAgentResponse. Returns true only if BOTH gates pass.
// ---------------------------------------------------------------------------

import type { createAdminClient } from "@/lib/supabase/admin"

/**
 * How long a human takeover silences the bot for one contact.
 *
 * It used to be forever: `ai_paused_at` was written on every human reply and
 * never read again, so answering a customer by hand once muted the bot for
 * that customer permanently. Fourteen contacts had been stuck that way, the
 * oldest since June, growing by about seven a month — each one a returning
 * customer who got no reply at night or on a weekend.
 *
 * Then it was 7 days, which was too long once the team started answering with
 * quick voice notes from the inbox: one audio muted the bot for a week and the
 * customer's next question ("como puedo pagar?") went unanswered.
 *
 * Then 30 minutes. The clock restarts on every human message
 * (pauseAIForContact rewrites ai_paused_at), so the bot never cuts into a
 * conversation someone is actively handling; once the person has moved on, the
 * bot picks the customer back up — reading what the asesor said.
 *
 * Now 15 minutes, because the restart compounds: the shop answers from the
 * phone several times across an afternoon and each message pushes the window
 * out again, so 30 minutes on paper was hours in practice. Measured over the
 * first five days on the 305, two thirds of the long silences were a clock
 * restarted by a later shop message, not one 30-minute wait. When the window
 * does expire the bot is fast — it answers the customer's next message in
 * about 15 seconds — so the cost of shortening it is only the risk of
 * answering on top of someone typing slowly, and that someone's own next
 * message pushes the window out again anyway.
 *
 * Switching the bot off by hand for a contact (the inbox toggle) is different:
 * it stores no timestamp and stays off until someone switches it back on.
 */
export const TAKEOVER_EXPIRY_MINUTES = 15

export async function shouldAIReply(
  supabase: ReturnType<typeof createAdminClient>,
  contactId: string
): Promise<{ ok: boolean; reason?: string }> {
  // --- Global pause check ---
  // Fail CLOSED: a database hiccup must not override a kill switch. Staying
  // quiet costs one delayed reply; ignoring the switch means the bot answers
  // customers while Carlos is attending them in person.
  const { data: setting, error: settingError } = await supabase
    .from("crm_app_settings")
    .select("value")
    .eq("key", "ai_globally_paused")
    .maybeSingle()

  if (settingError) {
    console.error("[ShouldAIReply] Global pause lookup failed:", settingError)
    return { ok: false, reason: "settings_unreadable" }
  }
  if (setting?.value === true) {
    return { ok: false, reason: "global_pause" }
  }

  // --- Per-contact check ---
  const { data: contact, error: contactError } = await supabase
    .from("crm_contacts")
    .select("ai_enabled, ai_paused_at")
    .eq("id", contactId)
    .single()

  if (contactError || !contact) {
    console.error("[ShouldAIReply] Contact lookup failed:", contactError)
    return { ok: false, reason: "contact_unreadable" }
  }

  if (contact.ai_enabled === false) {
    const pausedAt = contact.ai_paused_at
      ? new Date(contact.ai_paused_at).getTime()
      : null

    // No timestamp = switched off by hand in the inbox: stays off until a
    // person switches it back on.
    if (pausedAt === null) {
      return { ok: false, reason: "contact_takeover" }
    }

    const expiryMs = TAKEOVER_EXPIRY_MINUTES * 60 * 1000
    if (Date.now() - pausedAt < expiryMs) {
      return { ok: false, reason: "contact_takeover" }
    }

    await resumeAIForContact(supabase, contactId)
    console.log(
      `[ShouldAIReply] Takeover expired after ${TAKEOVER_EXPIRY_MINUTES}min — AI resumed for ${contactId}`
    )
  }

  return { ok: true }
}

/**
 * Mark AI as paused for this contact. Called from the 3 outbound send
 * routes after a successful human-initiated send, for messages typed on the
 * shop phone, and by the UI toggle. Rewriting ai_paused_at restarts the
 * takeover clock.
 *
 * A timed pause never replaces a manual switch-off: writing to a customer the
 * bot was switched off for must not turn the bot back on when the timer ends.
 */
export async function pauseAIForContact(
  supabase: ReturnType<typeof createAdminClient>,
  contactId: string,
  opts: { manual?: boolean } = {}
): Promise<void> {
  // Retried once: if this write is lost the bot keeps answering on top of the
  // person who just took over the conversation.
  for (let attempt = 1; attempt <= 2; attempt++) {
    let update = supabase
      .from("crm_contacts")
      .update({
        ai_enabled: false,
        // manual = the inbox switch: no timestamp, so it never expires.
        ai_paused_at: opts.manual ? null : new Date().toISOString(),
      })
      .eq("id", contactId)
    if (!opts.manual) {
      // Skip a contact switched off by hand (ai_enabled false, no timestamp).
      // In the same statement, so a switch-off at that very moment still wins.
      update = update.or("ai_enabled.eq.true,ai_paused_at.not.is.null")
    }
    const { error } = await update
    if (!error) return
    console.error(`[ShouldAIReply] Pause failed (attempt ${attempt}):`, error)
  }
}

/**
 * Re-enable AI for this contact. Used by the UI toggle and by the takeover
 * expiry above.
 */
export async function resumeAIForContact(
  supabase: ReturnType<typeof createAdminClient>,
  contactId: string
): Promise<void> {
  await supabase
    .from("crm_contacts")
    .update({
      ai_enabled: true,
      ai_paused_at: null,
    })
    .eq("id", contactId)
}
