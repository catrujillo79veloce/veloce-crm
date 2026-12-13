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
