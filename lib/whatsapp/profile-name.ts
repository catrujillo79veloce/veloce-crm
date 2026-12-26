// ---------------------------------------------------------------------------
// The customer's WhatsApp name, for the shop's number (Telnyx).
//
// message.received never carries it. Telnyx also sends an account-level copy
// of each message, "whatsapp.messages", undocumented, and that one does
// (seen in a real webhook, 13 December 2026):
//
//   data.payload.contacts[0] = { profile: { name }, wa_id }
//   data.payload.messages[0] = { from: "+57…", from_user_id: "CO.…", … }
//
// The same event reports delivery statuses, with an empty name and no
// messages. How it names a customer who hides their number was not seen; every
// place an address could be is tried.
//
// It only fills in a name that is missing. A name somebody typed in the CRM,
// or one the customer already had, is never replaced.
// ---------------------------------------------------------------------------

import type { createAdminClient } from "@/lib/supabase/admin"
import { isWhatsAppUserId } from "@/lib/utils"
import { findWhatsAppContact, newWhatsAppContact } from "./contact-address"

type AdminClient = ReturnType<typeof createAdminClient>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const MAX_NAME = 60
// Built with RegExp: the "u" flag in a literal needs a newer compile target.
const INVISIBLE = new RegExp("\\p{C}", "gu")
const LETTER = new RegExp("\\p{L}", "u")

export interface ProfileName {
  /** Where the customer may be saved, the likeliest first. */
  addresses: string[]
  name: string
}

/** The name as saved, or null when it is not one ("." or only emojis). */
export function cleanProfileName(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const name = Array.from(raw.replace(INVISIBLE, "").replace(/\s+/g, " ").trim())
    .slice(0, MAX_NAME)
    .join("")
    .trim()
  return LETTER.test(name) ? name : null
}

export function parseProfileName(webhook: Json): ProfileName | null {
  const data: Json = webhook?.data ?? {}
  if (data.event_type !== "whatsapp.messages") return null
  const payload: Json = data.payload ?? {}
  const message: Json | undefined = payload.messages?.[0]
  const contact: Json | undefined = payload.contacts?.[0]
  if (!message || !contact) return null

  const name = cleanProfileName(contact.profile?.name)
  if (!name) return null

  const candidates = [message.from, contact.wa_id, message.from_user_id, contact.user_id]
    .map((a) => String(a ?? "").trim())
    .filter((a) => isWhatsAppUserId(a) || /^\+?[1-9]\d{6,14}$/.test(a))
  const addresses = Array.from(new Set(candidates))
  return addresses.length > 0 ? { addresses, name } : null
}

/** A contact still named with its number, or "Cliente oculto …1234". */
export function hasPlaceholderName(contact: {
  first_name: string | null
  last_name: string | null
}): boolean {
  const first = (contact.first_name ?? "").trim()
  const last = (contact.last_name ?? "").trim()
  if (first === "Cliente" && last.startsWith("oculto …")) return true
  return last === "" && (first === "" || /^\+?\d{7,}$/.test(first))
}

// This event and message.received arrive together, and the other one creates
// the contact.
const RETRY_MS = [0, 3_000, 10_000]

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export async function saveProfileName(
  supabase: AdminClient,
  profile: ProfileName,
  deps: { find?: typeof findWhatsAppContact; sleep?: (ms: number) => Promise<void> } = {}
): Promise<"saved" | "has_name" | "no_contact" | "failed"> {
  const find = deps.find ?? findWhatsAppContact
  const sleep = deps.sleep ?? wait

  let contactId: string | null = null
  for (const ms of RETRY_MS) {
    if (ms) await sleep(ms)
    for (const address of profile.addresses) {
      contactId = await find(supabase, address)
      if (contactId) break
    }
    if (contactId) break
  }
  if (!contactId) return "no_contact"

  const { data: contact } = await supabase
    .from("crm_contacts")
    .select("first_name, last_name")
    .eq("id", contactId)
    .maybeSingle()
  if (!contact) return "no_contact"
  if (!hasPlaceholderName(contact)) return "has_name"

  const { first_name, last_name } = newWhatsAppContact(profile.addresses[0], profile.name)
  const { data: updated, error } = await supabase
    .from("crm_contacts")
    .update({ first_name, last_name })
    .eq("id", contactId)
    // Somebody may have typed the name in the meantime.
    .eq("first_name", contact.first_name)
    .select("id")
  if (error) {
    console.error("[Telnyx] Profile name not saved:", error)
    return "failed"
  }
  if (!updated?.length) return "has_name"

  const oldName = `${contact.first_name ?? ""} ${contact.last_name ?? ""}`.trim()
  await renameTitles(supabase, contactId, oldName, profile.name)
  return "saved"
}

/**
 * The bot writes the customer's name into the titles of leads and tasks
 * ("Interés de compra — 300…"): the ones that end in the old number get the
 * name too. Best effort.
 */
async function renameTitles(
  supabase: AdminClient,
  contactId: string,
  oldName: string,
  newName: string
): Promise<void> {
  if (!oldName) return
  for (const table of ["crm_leads", "crm_tasks"] as const) {
    const { data, error } = await supabase
      .from(table)
      .select("id, title")
      .eq("contact_id", contactId)
    if (error) {
      console.error("[Telnyx] Titles not renamed:", table, error)
      continue
    }
    for (const row of (data ?? []) as { id: string; title: string | null }[]) {
      if (!row.title?.endsWith(` ${oldName}`)) continue
      const title = row.title.slice(0, -oldName.length) + newName
      await supabase.from(table).update({ title }).eq("id", row.id)
    }
  }
}
