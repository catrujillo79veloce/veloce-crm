// ---------------------------------------------------------------------------
// Finding a WhatsApp customer in the CRM by their address.
//
// The address (crm_contacts.whatsapp_phone) is the customer's phone or, for a
// customer who hides their number, WhatsApp's user id ("CO.2433…", see
// isWhatsAppUserId). Both go through normalizePhone, so the inbound webhook,
// the shop's echoes and every send agree on one form.
//
// Until December 2026 those user ids were stored as their digits alone
// ("2433…", 16 digits): no phone, and every send to it failed (Telnyx
// 40310). A contact still stored that way is upgraded to the real id the
// next time the customer writes or the shop answers from the phone.
//
// The database keeps one contact per address: a unique index on
// crm_whatsapp_key(whatsapp_phone) (whatsappKey in lib/contacts/identity).
// The lookup here searches every stored form that index treats as the same
// address, so a contact the index refuses to repeat is always found.
// ---------------------------------------------------------------------------

import type { createAdminClient } from "@/lib/supabase/admin"
import { isUniqueViolation } from "@/lib/contacts/identity"
import { isWhatsAppUserId, normalizePhone } from "@/lib/utils"

type AdminClient = ReturnType<typeof createAdminClient>

/**
 * Name for a customer who hides their number and whose name never came. It
 * ends in the id's last four characters: with one shared name, every such
 * customer would look alike in the inbox and the alerts, and the merge dialog
 * would offer them to each other as duplicates (same name and city).
 */
export function hiddenNumberName(address: string): {
  first_name: string
  last_name: string
} {
  const tail = address.replace(/[^A-Za-z0-9]/g, "").slice(-4)
  return { first_name: "Cliente", last_name: `oculto …${tail}` }
}

/**
 * How the old parser stored this WhatsApp user id (its digits), or null when
 * the address is a phone. Only past 15 digits, which no phone has, so it can
 * never be mistaken for somebody's number.
 */
export function legacyUserIdForm(address: string): string | null {
  if (!isWhatsAppUserId(address)) return null
  const digits = address.replace(/\D/g, "")
  return digits.length > 15 ? normalizePhone(digits) : null
}

/**
 * Every stored form that means this address (normalized first). A phone
 * outside Colombia is stored without "+" when it comes in ("52…") but the
 * shop's echoes name it with "+" ("+52…"): both forms are the same number.
 * A Colombian mobile can also sit there as its 10 digits alone (a manual or
 * older entry); the unique index counts that as the same number too.
 */
export function whatsappAddressVariants(address: string): string[] {
  const normalized = normalizePhone(address)
  if (!normalized) return []
  if (isWhatsAppUserId(normalized)) {
    const legacy = legacyUserIdForm(normalized)
    return legacy ? [normalized, legacy] : [normalized]
  }
  const other = normalized.startsWith("+") ? normalized.slice(1) : "+" + normalized
  if (other.length <= 1) return [normalized]
  const local = /^\+573\d{9}$/.test(normalized) ? normalized.slice(3) : null
  return local ? [normalized, other, local] : [normalized, other]
}

/** Identity fields of a contact created from a WhatsApp message. */
export function newWhatsAppContact(
  address: string,
  senderName?: string
): { first_name: string; last_name: string; whatsapp_phone: string; phone: string | null } {
  const hidden = isWhatsAppUserId(address)
  const name = senderName?.trim()
  const hiddenName = hiddenNumberName(address)
  return {
    first_name: name ? name.split(" ")[0] : hidden ? hiddenName.first_name : address,
    last_name: name
      ? name.split(" ").slice(1).join(" ")
      : hidden
        ? hiddenName.last_name
        : "",
    whatsapp_phone: address,
    // A user id is not a phone: leave the phone empty rather than fake one.
    phone: hidden ? null : address,
  }
}

interface AddressRow {
  id: string
  whatsapp_phone: string | null
  phone: string | null
  first_name: string | null
}

/**
 * Ids of the contacts with this WhatsApp address, most recently active first
 * (a customer can exist twice when two of their first messages arrive at
 * once). Contacts found under the old digits-only form are upgraded in place.
 */
export async function findWhatsAppContacts(
  supabase: AdminClient,
  address: string
): Promise<string[]> {
  const variants = whatsappAddressVariants(address)
  if (variants.length === 0) return []
  const [normalized] = variants
  const legacy = legacyUserIdForm(normalized)

  const { data, error } = await supabase
    .from("crm_contacts")
    .select("id, whatsapp_phone, phone, first_name")
    .in("whatsapp_phone", variants)
    .order("updated_at", { ascending: false })
    .limit(5)
  if (error) console.error("[WhatsApp] Contact lookup failed:", error)
  const rows = (data ?? []) as AddressRow[]

  // Only the old digits-only form of a user id is rewritten; a phone found
  // under its other form ("52…" / "+52…") is left exactly as it was saved.
  for (const row of rows) {
    if (legacy && row.whatsapp_phone === legacy) {
      await upgradeLegacyContact(supabase, row, normalized)
    }
  }
  return rows.map((r) => r.id)
}

/** The contact the conversation continues on (see above), or null. */
export async function findWhatsAppContact(
  supabase: AdminClient,
  address: string
): Promise<string | null> {
  return (await findWhatsAppContacts(supabase, address))[0] ?? null
}

async function upgradeLegacyContact(
  supabase: AdminClient,
  row: AddressRow,
  address: string
): Promise<void> {
  const legacy = row.whatsapp_phone
  const changes: Record<string, string | null> = { whatsapp_phone: address }
  if (row.phone === legacy) changes.phone = null
  if (row.first_name === legacy) Object.assign(changes, hiddenNumberName(address))
  const { error } = await supabase.from("crm_contacts").update(changes).eq("id", row.id)
  if (isUniqueViolation(error)) {
    // A contact under the real id already exists (the unique index refuses a
    // second one): this row stays in the old form until the two are merged.
    // Both are still returned, so nothing of this customer is lost meanwhile.
    console.warn("[WhatsApp] Hidden-number contact not upgraded, the real id has its own contact:", row.id)
  } else if (error) {
    console.error("[WhatsApp] Could not upgrade a hidden-number contact:", error)
  } else {
    console.log("[WhatsApp] Hidden-number contact upgraded:", row.id)
  }
}
