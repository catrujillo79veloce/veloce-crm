// ---------------------------------------------------------------------------
// Messages sent from the WhatsApp Business app on the shop phone.
//
// With coexistence, people at the shop keep answering customers from the
// phone. Each of those messages arrives here as an "echo". Two things follow:
//
//   1. It is saved in the conversation, so the CRM thread and the bot's
//      history show what the customer was actually told.
//   2. The bot steps back for that customer (the same takeover rule as a
//      reply from the CRM inbox), so it never talks over a person.
//
// The app also sends messages by itself (greeting, away message, the reply set
// up on an ad), and those arrive as echoes too. They are saved like any other,
// but marked `automated` and they do NOT make the bot step back: nobody took
// the conversation over. How they are told apart: lib/whatsapp/echo-kind.ts.
// ---------------------------------------------------------------------------

import { isAdminPhone } from "@/lib/ai/escalation"
import { pauseAIForContact } from "@/lib/ai/should-reply"
import { describeDbError } from "@/lib/contacts/identity"
import { saveInboundInteraction } from "@/lib/contacts/ingest"
import type { BusinessAppEcho } from "@/lib/integrations/telnyx"
import type { createAdminClient } from "@/lib/supabase/admin"
import { normalizePhone } from "@/lib/utils"
import { findWhatsAppContacts } from "@/lib/whatsapp/contact-address"
import {
  AUTO_MAX_SECONDS,
  OPENING_GRACE_SECONDS,
  OPENING_LOOKBACK_HOURS,
  couldBeAutomatic,
  isAutomaticEcho,
} from "@/lib/whatsapp/echo-kind"

type AdminClient = ReturnType<typeof createAdminClient>

/**
 * The customer's own message travels in a separate webhook processed in
 * parallel, so it can be saved after the app's automatic reply to it arrives
 * here. Its contact is created, or touched (updated_at), as soon as its
 * webhook lands (text: 6 s after the WhatsApp time, 15 s at worst); the
 * message itself only once a photo or a voice note has been downloaded and
 * read (up to 20 s). These waits cover that, and only happen for a long text
 * at the start of a conversation: a person's reply in a running chat is
 * decided at once.
 *
 * TOUCH_WAITS_MS: when nothing of the customer's is saved and the contact was
 * not touched either, look a little longer before concluding the shop wrote
 * first. The two webhooks usually land almost together (of 29 greetings up to
 * 13 Dec 2026 the customer's landed after the greeting twice, by 0.1–0.2 s),
 * but a cold start or a Telnyx retry can delay one by seconds, and a returning
 * customer's contact already exists, so nothing else waits for it. Guessing
 * "the shop wrote first" wrongly silences the bot for the whole takeover
 * window; guessing it late
 * only delays the pause by a few seconds. Hence ~7 s, still far from the 20 s
 * of INBOUND_WAITS_MS.
 */
export const CONTACT_WAITS_MS = [1000, 1000, 2000, 3000]
export const TOUCH_WAITS_MS = [1000, 1000, 2000, 3000]
export const INBOUND_WAITS_MS = [1000, 1000, 1000, 2000, 2000, 3000, 3000, 3000, 4000]

export interface EchoOptions {
  /** Injected by tests; waits for real otherwise. */
  sleep?: (ms: number) => Promise<void>
}

export type EchoOutcome =
  | "saved"
  | "automatic"
  | "duplicate"
  | "unknown_contact"
  | "skipped"

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export async function processBusinessAppEcho(
  supabase: AdminClient,
  echo: BusinessAppEcho,
  options: EchoOptions = {}
): Promise<EchoOutcome> {
  const sleep = options.sleep ?? realSleep

  // The operator's own chat with the shop number is not a customer thread.
  if (await isAdminPhone(echo.to)) return "skipped"

  const phone = normalizePhone(echo.to)
  const mayBeAutomatic = couldBeAutomatic(echo.text)

  let contactIds = await contactsFor(supabase, phone)
  // A brand-new customer's contact can also still be on its way.
  for (const ms of mayBeAutomatic ? CONTACT_WAITS_MS : []) {
    if (contactIds.length > 0) break
    await sleep(ms)
    contactIds = await contactsFor(supabase, phone)
  }
  // Someone the CRM has never seen (a supplier, a friend): nothing to track.
  if (contactIds.length === 0) return "unknown_contact"

  const automatic =
    mayBeAutomatic && (await isAutomatic(supabase, echo, contactIds, sleep))

  // A merge of duplicate contacts can delete the contact found above while
  // this is in flight (23503): the customer's contacts are then looked up
  // again and the message saved on the one that took over this number.
  let copies = contactIds
  const saved = await saveInboundInteraction(
    supabase,
    {
      contact_id: contactIds[0],
      type: "whatsapp_message",
      direction: "outbound",
      body: echo.text,
      // No media_url: Telnyx sends no URL for an echo, so there is nothing to
      // download or transcribe. The kind alone is what the bot needs — without
      // it the only trace is the bracketed placeholder in `body`, and the bot
      // answers over the voice note instead of asking for an asesor. The
      // inbox only draws a media bubble when BOTH are set, so this changes
      // nothing there (the placeholder text still shows).
      media_type: echo.mediaKind ?? null,
      channel_message_id: `echo:${echo.messageId}`,
      channel_metadata: {
        ...(automatic ? { automated: true } : { human_reply: true }),
        via: "whatsapp_business_app",
        provider: "telnyx",
      },
      occurred_at: echo.occurredAt,
    },
    {
      label: "Echo",
      refindContact: async () => {
        const current = await contactsFor(supabase, phone)
        // The old ids too: if the lookup fails, the copies still alive are
        // paused all the same (a deleted one is a no-op).
        copies = Array.from(new Set([...current, ...contactIds]))
        return current[0] ?? null
      },
    }
  )

  if (saved.status === "duplicate") return "duplicate"
  if (saved.status === "lost") {
    console.error("[Echo] Could not save the message:", describeDbError(saved.error))
  }

  if (automatic) return saved.status === "saved" ? "automatic" : "skipped"

  // A person wrote: the bot steps back even when the message could not be
  // saved, since a pause never hurts then and missing it lets the bot talk
  // over them. A customer can exist twice (two of their messages creating the
  // contact at the same moment): every copy is paused, the next message may
  // land on either.
  await Promise.all(copies.map((id) => pauseAIForContact(supabase, id)))
  return saved.status === "saved" ? "saved" : "skipped"
}

/**
 * Contacts with this WhatsApp address, most recently active first. The same
 * lookup as the inbound webhook, so a customer who hides their number
 * (WhatsApp user id instead of a phone) is found here too.
 */
function contactsFor(supabase: AdminClient, phone: string): Promise<string[]> {
  return findWhatsAppContacts(supabase, phone)
}

async function isAutomatic(
  supabase: AdminClient,
  echo: BusinessAppEcho,
  contactIds: string[],
  sleep: (ms: number) => Promise<void>
): Promise<boolean> {
  const echoMs = Date.parse(echo.occurredAt)
  if (Number.isNaN(echoMs)) return false

  // A running conversation: a person, decided without waiting for anything.
  if (!(await conversationOpening(supabase, contactIds, echoMs))) return false

  let firstAt = await firstCustomerMessageAt(supabase, echoMs, contactIds)
  if (firstAt === null) {
    // Nothing of theirs saved yet. If no message of theirs is on its way
    // either, nobody wrote: the shop wrote first, and that is a person.
    let onItsWay = await customerJustWrote(supabase, echoMs, contactIds)
    for (const ms of TOUCH_WAITS_MS) {
      if (onItsWay || firstAt !== null) break
      await sleep(ms)
      firstAt = await firstCustomerMessageAt(supabase, echoMs, contactIds)
      onItsWay = await customerJustWrote(supabase, echoMs, contactIds)
    }
    if (!onItsWay && firstAt === null) {
      // Logged to check the waits against real traffic: a greeting taken for
      // this would show up here with a customer message right after.
      console.log("[Telnyx] Business app message: shop wrote first, nothing of the customer's seen")
      return false
    }

    for (const ms of INBOUND_WAITS_MS) {
      if (firstAt !== null) break
      await sleep(ms)
      firstAt = await firstCustomerMessageAt(supabase, echoMs, contactIds)
    }
  }

  return isAutomaticEcho({
    text: echo.text,
    conversationOpening: true,
    secondsAfterCustomer: firstAt === null ? null : (echoMs - firstAt) / 1000,
  })
}

/**
 * Rule 1 of echo-kind.ts: in the OPENING_LOOKBACK_HOURS before the echo,
 * nothing went to the customer on WhatsApp but the app's own automatic
 * messages, and the customer wrote nothing older than OPENING_GRACE_SECONDS.
 * Anything unreadable counts as a running conversation (= a person).
 */
async function conversationOpening(
  supabase: AdminClient,
  contactIds: string[],
  echoMs: number
): Promise<boolean> {
  const since = new Date(echoMs - OPENING_LOOKBACK_HOURS * 3_600_000).toISOString()

  const sent = await supabase
    .from("crm_interactions")
    .select("channel_metadata")
    .in("contact_id", contactIds)
    .eq("type", "whatsapp_message")
    .eq("direction", "outbound")
    .gt("occurred_at", since)
    .lt("occurred_at", new Date(echoMs).toISOString())
    .limit(20)
  if (sent.error || !sent.data) return false
  const somethingReal = sent.data.some((row) => {
    const meta = (row.channel_metadata ?? {}) as Record<string, unknown>
    return meta.automated !== true
  })
  if (somethingReal) return false

  const earlier = await supabase
    .from("crm_interactions")
    .select("id")
    .in("contact_id", contactIds)
    .eq("type", "whatsapp_message")
    .eq("direction", "inbound")
    .gt("occurred_at", since)
    .lt("occurred_at", new Date(echoMs - OPENING_GRACE_SECONDS * 1000).toISOString())
    .limit(1)
  if (earlier.error || !earlier.data) return false
  return earlier.data.length === 0
}

/**
 * WhatsApp time (ms) of the customer's first message of this start: the
 * earliest one in the OPENING_GRACE_SECONDS before the echo (rule 1 already
 * made sure nothing of theirs is older). The app's greeting answers that
 * first message, so the seconds are counted from it, not from the latest of a
 * burst. Saved time does not matter: a photo is saved ~15 s late.
 */
async function firstCustomerMessageAt(
  supabase: AdminClient,
  echoMs: number,
  contactIds: string[]
): Promise<number | null> {
  const { data, error } = await supabase
    .from("crm_interactions")
    .select("occurred_at")
    .in("contact_id", contactIds)
    .eq("type", "whatsapp_message")
    .eq("direction", "inbound")
    .gte("occurred_at", new Date(echoMs - OPENING_GRACE_SECONDS * 1000).toISOString())
    .lte("occurred_at", new Date(echoMs).toISOString())
    .order("occurred_at", { ascending: true })
    .limit(1)
  if (error || !data || data.length === 0) return null
  return Date.parse(data[0].occurred_at as string)
}

/**
 * Whether a message of the customer's landed just now: its webhook touches
 * the contact (or creates it) before a photo or voice note is downloaded, so
 * this shows up well before the message itself is saved.
 */
async function customerJustWrote(
  supabase: AdminClient,
  echoMs: number,
  contactIds: string[]
): Promise<boolean> {
  const { data, error } = await supabase
    .from("crm_contacts")
    .select("id")
    .in("id", contactIds)
    .gte("updated_at", new Date(echoMs - AUTO_MAX_SECONDS * 1000).toISOString())
    .limit(1)
  // Unreadable: assume it may have, and let the waits for the message decide.
  if (error || !data) return true
  return data.length > 0
}
