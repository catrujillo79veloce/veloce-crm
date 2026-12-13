// ---------------------------------------------------------------------------
// The inbox's bot switch (🤖 in the conversation header).
//
// It acts on the customer, not on one contact: a customer saved twice (two
// first messages at the same moment) has two contacts, and their next message
// may land on either. Switched off on the copy the team has open only, the bot
// would still answer on the other one.
// ---------------------------------------------------------------------------

import { customerCopies } from "@/lib/ai/reply-guards"
import { mergedInto } from "@/lib/contacts/merged-into"
import { pauseAIForContact, resumeAIForContact } from "@/lib/ai/should-reply"
import type { createAdminClient } from "@/lib/supabase/admin"

type AdminClient = ReturnType<typeof createAdminClient>

/** Switch the bot on or off for this contact and its copies; returns their ids. */
export async function switchBotForCustomer(
  admin: AdminClient,
  contactId: string,
  enabled: boolean
): Promise<string[]> {
  const { data: contact, error } = await admin
    .from("crm_contacts")
    .select("whatsapp_phone")
    .eq("id", contactId)
    .maybeSingle()
  if (error) console.error("[Bot switch] Contact lookup failed:", error)

  const copies = await customerCopies(admin, contactId, contact?.whatsapp_phone)
  await Promise.all(
    copies.map((id) =>
      enabled
        ? resumeAIForContact(admin, id)
        : // manual = no timestamp: stays off until someone switches it back on.
          pauseAIForContact(admin, id, { manual: true })
    )
  )
  return copies
}

export type BotSwitchOutcome =
  | {
      ok: true
      /** The contact switched: the one asked for, or the one it was merged into. */
      contactId: string
      /** Set when the contact asked for had been merged into contactId. */
      mergedInto: string | null
      /** Every copy switched (switchBotForCustomer). */
      copies: string[]
    }
  | { ok: false; reason: "not_found" | "lookup_failed" }

async function contactExists(
  admin: AdminClient,
  contactId: string
): Promise<boolean | null> {
  const { data, error } = await admin
    .from("crm_contacts")
    .select("id")
    .eq("id", contactId)
    .maybeSingle()
  if (error) {
    // 22P02: not a uuid, so no such contact.
    if (error.code === "22P02") return false
    console.error("[Bot switch] Contact lookup failed:", error)
    return null
  }
  return Boolean(data)
}

/**
 * The inbox switch on a contact that may have been merged away while the
 * inbox still showed it: the customer now lives in the contact it was merged
 * into, so that is the one switched (or the bot would keep answering there).
 * Not found only when the contact is gone and was never merged.
 */
export async function switchBotFollowingMerge(
  admin: AdminClient,
  contactId: string,
  enabled: boolean
): Promise<BotSwitchOutcome> {
  const exists = await contactExists(admin, contactId)
  if (exists === null) return { ok: false, reason: "lookup_failed" }

  let target = contactId
  let merged: string | null = null
  if (!exists) {
    merged = await mergedInto(admin, contactId)
    if (!merged) return { ok: false, reason: "not_found" }
    const keeperExists = await contactExists(admin, merged)
    if (keeperExists === null) return { ok: false, reason: "lookup_failed" }
    if (!keeperExists) return { ok: false, reason: "not_found" }
    target = merged
  }

  const copies = await switchBotForCustomer(admin, target, enabled)
  return { ok: true, contactId: target, mergedInto: merged, copies }
}
