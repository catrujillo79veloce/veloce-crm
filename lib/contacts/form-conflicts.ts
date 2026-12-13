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
import { whatsappAddressVariants } from "@/lib/whatsapp/contact-address"
import { isWhatsAppUserId } from "@/lib/utils"

export interface ExistingContact {
  id: string
  first_name: string | null
  last_name: string | null
}

/**
 * Every stored form the unique key treats as this address: the normalized
 * one and its other forms (whatsappAddressVariants: with or without "+", the
 * old digits-only form of a WhatsApp user id), plus the bare 10 digits of a
 * Colombian mobile, which the key also reads as 57….
 */
export function whatsappLookupForms(address: string): string[] {
  const forms = whatsappAddressVariants(address)
  for (const form of [...forms]) {
    if (isWhatsAppUserId(form)) continue
    const digits = form.replace(/\D/g, "")
    if (digits.length === 12 && digits.startsWith("573")) forms.push(digits.slice(2))
  }
  return Array.from(new Set(forms))
}

/** The oldest other contact with this WhatsApp address, or null. */
export async function findContactWithWhatsApp(
  supabase: SupabaseClient,
  address: string,
  excludeId?: string
): Promise<ExistingContact | null> {
  const forms = whatsappLookupForms(address)
  if (forms.length === 0) return null

  let query = supabase
    .from("crm_contacts")
    .select("id, first_name, last_name")
    .in("whatsapp_phone", forms)
  if (excludeId) query = query.neq("id", excludeId)
  const { data, error } = await query.order("created_at", { ascending: true }).limit(1)
  if (error) {
    console.error("[Contacts] Lookup of the contact with that WhatsApp failed:", error)
    return null
  }
  const [row] = (data ?? []) as ExistingContact[]
  return row ?? null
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
