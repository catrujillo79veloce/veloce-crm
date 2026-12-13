// ---------------------------------------------------------------------------
// Where a merged-away contact went.
//
// Merging two copies of a customer deletes one of them; links to it keep
// circulating (alerts already sent, open tabs). crm_contact_merged_into
// follows the merge log (crm_contact_merges) to the contact that kept the
// history, so those links can redirect there instead of showing a 404.
// ---------------------------------------------------------------------------

import type { SupabaseClient } from "@supabase/supabase-js"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The id of the contact this one was merged into, or null when it never was
 * merged, the id is malformed, or the lookup failed (the caller then shows
 * "not found", as before).
 */
export async function mergedInto(
  supabase: Pick<SupabaseClient, "rpc">,
  id: string
): Promise<string | null> {
  if (!UUID.test(id)) return null
  const { data, error } = await supabase.rpc("crm_contact_merged_into", { p_id: id })
  if (error) {
    console.error("[Contacts] Merge lookup failed:", error)
    return null
  }
  // Never point a contact at itself: that would redirect forever.
  return typeof data === "string" && UUID.test(data) && data !== id ? data : null
}

export const MERGED_AWAY_MESSAGE =
  "Este contacto se fusionó con otro y no se guardó nada. Recarga la página: te llevará al contacto que quedó."

export const CONTACT_GONE_MESSAGE = "Este contacto ya no existe y no se guardó nada. Recarga la página."

/**
 * Something was saved against a contact and the database refused it with a
 * foreign key error (23503). When the contact itself is gone, the Spanish
 * explanation (merged into another copy, or deleted); null when the contact
 * still exists, so the refusal was about something else.
 */
export async function goneContactMessage(
  supabase: Pick<SupabaseClient, "rpc" | "from">,
  contactId: string
): Promise<string | null> {
  const { data, error } = await supabase
    .from("crm_contacts")
    .select("id")
    .eq("id", contactId)
    .maybeSingle()
  if (error) {
    console.error("[Contacts] Contact lookup failed:", error)
    return null
  }
  if (data) return null
  return (await mergedInto(supabase, contactId)) ? MERGED_AWAY_MESSAGE : CONTACT_GONE_MESSAGE
}
