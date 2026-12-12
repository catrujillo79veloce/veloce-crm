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
import type { BusinessAppEcho } from "@/lib/integrations/telnyx"
import type { createAdminClient } from "@/lib/supabase/admin"
import { normalizePhone } from "@/lib/utils"
import {
  AUTO_MAX_SECONDS,
  AUTO_MIN_OTHER_CUSTOMERS,
  couldBeAutomatic,
  isAutomaticEcho,
} from "@/lib/whatsapp/echo-kind"

type AdminClient = ReturnType<typeof createAdminClient>

/**
 * The customer's own message travels in a separate webhook processed in
 * parallel, so it is sometimes saved a moment after the app's automatic reply
 * to it arrives here (2 of the first 20, by 60–160 ms). Before deciding, look
 * again a few times — only for texts that could be automatic at all.
 */
const LOOK_AGAIN_TIMES = 3
const LOOK_AGAIN_MS = 1000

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
  for (let i = 0; contactIds.length === 0 && mayBeAutomatic && i < LOOK_AGAIN_TIMES; i++) {
    await sleep(LOOK_AGAIN_MS)
    contactIds = await contactsFor(supabase, phone)
  }
  // Someone the CRM has never seen (a supplier, a friend): nothing to track.
  if (contactIds.length === 0) return "unknown_contact"

  const automatic =
    mayBeAutomatic && (await isAutomatic(supabase, echo, contactIds, sleep))

  const { error } = await supabase.from("crm_interactions").insert({
    contact_id: contactIds[0],
    type: "whatsapp_message",
    direction: "outbound",
    body: echo.text,
    channel_message_id: `echo:${echo.messageId}`,
    channel_metadata: {
      ...(automatic ? { automated: true } : { human_reply: true }),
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

  if (automatic) return "automatic"

  // A customer can exist twice (two of their messages creating the contact at
  // the same moment). Pause every copy: the next message may land on either.
  await Promise.all(contactIds.map((id) => pauseAIForContact(supabase, id)))
  return "saved"
}

/** Contacts with this WhatsApp number, most recently active first. */
async function contactsFor(supabase: AdminClient, phone: string): Promise<string[]> {
  const { data } = await supabase
    .from("crm_contacts")
    .select("id")
    .eq("whatsapp_phone", phone)
    .order("updated_at", { ascending: false })
    .limit(5)
  return (data ?? []).map((c) => c.id as string)
}

async function isAutomatic(
  supabase: AdminClient,
  echo: BusinessAppEcho,
  contactIds: string[],
  sleep: (ms: number) => Promise<void>
): Promise<boolean> {
  const sameTextOtherCustomers = await otherCustomersWithText(
    supabase,
    echo.text,
    contactIds
  )
  // Not a known automatic text: a person, without waiting for anything.
  if (sameTextOtherCustomers < AUTO_MIN_OTHER_CUSTOMERS) return false

  let secondsAfterCustomer = await secondsSinceCustomerWrote(supabase, echo, contactIds)
  for (let i = 0; secondsAfterCustomer === null && i < LOOK_AGAIN_TIMES; i++) {
    await sleep(LOOK_AGAIN_MS)
    secondsAfterCustomer = await secondsSinceCustomerWrote(supabase, echo, contactIds)
  }

  return isAutomaticEcho({
    text: echo.text,
    secondsAfterCustomer,
    sameTextOtherCustomers,
  })
}

/** How many other customers already got exactly this text from the app. */
async function otherCustomersWithText(
  supabase: AdminClient,
  text: string,
  contactIds: string[]
): Promise<number> {
  const { data, error } = await supabase
    .from("crm_interactions")
    .select("contact_id")
    .eq("type", "whatsapp_message")
    .eq("direction", "outbound")
    .eq("channel_metadata->>via", "whatsapp_business_app")
    .eq("body", text)
    .limit(50)
  // Unreadable = unknown = a person (the bot waits; it never talks over anyone).
  if (error || !data) return 0
  const others = new Set(
    data
      .map((r) => r.contact_id as string)
      .filter((id) => !contactIds.includes(id))
  )
  return others.size
}

/**
 * Seconds from the customer's latest message to the echo, using the WhatsApp
 * time of both. null when the customer wrote nothing in the AUTO_MAX_SECONDS
 * before it.
 */
async function secondsSinceCustomerWrote(
  supabase: AdminClient,
  echo: BusinessAppEcho,
  contactIds: string[]
): Promise<number | null> {
  const echoMs = Date.parse(echo.occurredAt)
  if (Number.isNaN(echoMs)) return null
  const { data, error } = await supabase
    .from("crm_interactions")
    .select("occurred_at")
    .in("contact_id", contactIds)
    .eq("type", "whatsapp_message")
    .eq("direction", "inbound")
    .gte("occurred_at", new Date(echoMs - AUTO_MAX_SECONDS * 1000).toISOString())
    .lte("occurred_at", new Date(echoMs).toISOString())
    .order("occurred_at", { ascending: false })
    .limit(1)
  if (error || !data || data.length === 0) return null
  return (echoMs - Date.parse(data[0].occurred_at as string)) / 1000
}
