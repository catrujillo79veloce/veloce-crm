// ---------------------------------------------------------------------------
// The contact form (create / edit) against the unique WhatsApp index.
//
// crm_contacts holds one contact per WhatsApp address (unique index
// crm_contacts_whatsapp_key_unique on crm_whatsapp_key(whatsapp_phone)).
// Saving a WhatsApp that another contact already has fails with 23505; the
// form then names that contact and links to it, instead of showing Postgres's
// English text.
// ---------------------------------------------------------------------------

import type { SupabaseClient } from "@supabase/supabase-js"
import { whatsappKey } from "@/lib/contacts/identity"

export interface ExistingContact {
  id: string
  first_name: string | null
  last_name: string | null
}

/** Candidates are narrowed in the database by this many trailing digits. */
const TAIL_DIGITS = 10

/**
 * LIKE pattern that every stored form of this address matches: the last
 * digits of its key ("%3001112233"). It finds "+573001112233",
 * "573001112233", "3001112233" and "+3001112233" alike, and a WhatsApp user
 * id under any prefix ("CO.…", "XX.…") or in its old digits-only form. It
 * finds more than that too (another country's number with the same last
 * digits): the caller keeps only the rows whose key is equal, which is exactly
 * what the unique index compares. Null when the address has no digits.
 */
export function whatsappLookupPattern(address: string): string | null {
  const key = whatsappKey(address)
  return key ? `%${key.slice(-TAIL_DIGITS)}` : null
}

/**
 * The oldest other contact whose WhatsApp has the same key as this address
 * (the one the unique index refused the save over), or null.
 */
export async function findContactWithWhatsApp(
  supabase: SupabaseClient,
  address: string,
  excludeId?: string
): Promise<ExistingContact | null> {
  const key = whatsappKey(address)
  const pattern = whatsappLookupPattern(address)
  if (!key || !pattern) return null

  let query = supabase
    .from("crm_contacts")
    .select("id, first_name, last_name, whatsapp_phone, created_at")
    .like("whatsapp_phone", pattern)
  if (excludeId) query = query.neq("id", excludeId)
  const { data, error } = await query.order("created_at", { ascending: true }).limit(50)
  if (error) {
    console.error("[Contacts] Lookup of the contact with that WhatsApp failed:", error)
    return null
  }
  const rows = (data ?? []) as (ExistingContact & { whatsapp_phone: string | null })[]
  const row = rows.find((r) => whatsappKey(r.whatsapp_phone) === key)
  return row ? { id: row.id, first_name: row.first_name, last_name: row.last_name } : null
}

/** Spanish error for a WhatsApp another contact already has. */
export function whatsappTakenMessage(existing: ExistingContact | null): string {
  if (!existing) {
    return "Ya existe otro contacto con ese WhatsApp (búscalo en Contactos o fusiónalos)."
  }
  const name =
    [existing.first_name, existing.last_name]
      .map((part) => part?.trim())
      .filter(Boolean)
      .join(" ") || "sin nombre"
  return `Ya existe un contacto con ese WhatsApp: ${name} (ábrelo en Contactos o fusiónalos).`
}
