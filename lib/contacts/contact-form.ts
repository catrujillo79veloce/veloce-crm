// ---------------------------------------------------------------------------
// What the contact form (create / edit) writes to crm_contacts.
//
// An edit writes only the fields the user changed, and only if each of them
// still holds the value the form loaded. Anything else may have changed in the
// meantime and must survive the save: a merge that gave this contact the other
// copy's WhatsApp, its "No contactar" or its real name; the bot pausing it; a
// teammate. Before, the form wrote every field back as it had loaded them, and
// a form opened before a merge undid it.
//
// No server imports here: the form uses these types and editableContact().
// ---------------------------------------------------------------------------

import { normalizePhone } from "@/lib/utils"
import type { ContactSource, ContactStatus } from "@/lib/types"

/** What the form sends, as typed. */
export interface ContactFormData {
  first_name: string
  last_name: string
  email?: string
  phone?: string
  whatsapp_phone?: string
  source: ContactSource
  city?: string
  neighborhood?: string
  cycling_experience?: string
  bike_type?: string
  interests?: string
  notes?: string
  status?: ContactStatus
  assigned_to?: string
}

/** The stored values of the fields the edit form shows, as it loaded them. */
export interface EditableContact {
  first_name: string | null
  last_name: string | null
  email: string | null
  phone: string | null
  whatsapp_phone: string | null
  source: ContactSource | null
  city: string | null
  neighborhood: string | null
  cycling_experience: string | null
  bike_type: string | null
  interests: string[] | null
  status: ContactStatus | null
}

const EDITABLE_FIELDS = [
  "first_name",
  "last_name",
  "email",
  "phone",
  "whatsapp_phone",
  "source",
  "city",
  "neighborhood",
  "cycling_experience",
  "bike_type",
  "interests",
  "status",
] as const satisfies readonly (keyof EditableContact)[]

/** Only the editable fields of a contact, untouched (what the form sends back). */
export function editableContact(contact: { [K in keyof EditableContact]?: EditableContact[K] }): EditableContact {
  const out = {} as Record<keyof EditableContact, unknown>
  for (const field of EDITABLE_FIELDS) out[field] = contact[field] ?? null
  return out as EditableContact
}

/** The form as it shows a contact before any change (ContactForm's initial state). */
export function formFromContact(contact: EditableContact): ContactFormData {
  return {
    first_name: contact.first_name ?? "",
    last_name: contact.last_name ?? "",
    email: contact.email || undefined,
    phone: contact.phone || undefined,
    whatsapp_phone: contact.whatsapp_phone || undefined,
    source: contact.source ?? "manual",
    city: (contact.city ?? "Medellin") || undefined,
    neighborhood: contact.neighborhood || undefined,
    cycling_experience: contact.cycling_experience || undefined,
    bike_type: contact.bike_type || undefined,
    interests: contact.interests?.join(", ") || undefined,
    status: contact.status ?? "active",
  }
}

function splitInterests(text: string | undefined): string[] {
  return (text ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

/** A new contact's row, from the form. */
export function newContactRow(form: ContactFormData): Record<string, unknown> {
  const row: Record<string, unknown> = {
    first_name: form.first_name.trim(),
    last_name: (form.last_name ?? "").trim(),
    source: form.source || "manual",
    city: form.city?.trim() || "Medellin",
    status: form.status || "active",
  }
  if (form.email) row.email = form.email.trim().toLowerCase()
  if (form.phone) row.phone = normalizePhone(form.phone)
  if (form.whatsapp_phone) row.whatsapp_phone = normalizePhone(form.whatsapp_phone)
  if (form.neighborhood) row.neighborhood = form.neighborhood.trim()
  if (form.cycling_experience) row.cycling_experience = form.cycling_experience
  if (form.bike_type) row.bike_type = form.bike_type.trim()
  if (form.interests) row.interests = splitInterests(form.interests)
  if (form.assigned_to) row.assigned_to = form.assigned_to
  return row
}

/** Every editable column as the form would store it. */
export function contactColumns(form: ContactFormData): Record<keyof EditableContact, unknown> {
  return {
    first_name: form.first_name.trim(),
    last_name: (form.last_name ?? "").trim(),
    email: form.email?.trim().toLowerCase() || null,
    phone: form.phone ? normalizePhone(form.phone) : null,
    whatsapp_phone: form.whatsapp_phone ? normalizePhone(form.whatsapp_phone) : null,
    source: form.source,
    city: form.city?.trim() || "Medellin",
    neighborhood: form.neighborhood?.trim() || null,
    cycling_experience: form.cycling_experience || null,
    bike_type: form.bike_type?.trim() || null,
    interests: splitInterests(form.interests),
    status: form.status || "active",
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a ?? []) === JSON.stringify(b ?? [])
  return (a ?? null) === (b ?? null)
}

export interface ContactEdit {
  /** The columns the user changed, as they will be stored. */
  changes: Partial<Record<keyof EditableContact, unknown>>
  /**
   * For each changed column but interests (an array), the value it held when
   * the form loaded: the update only applies while it still holds it.
   */
  expected: Partial<Record<keyof EditableContact, string | null>>
}

/**
 * What an edit writes: the columns whose stored form differs between what the
 * user sent and what the form showed at first. A field left alone is never
 * written, so whatever changed it meanwhile stays.
 */
export function contactEdit(form: ContactFormData, original: EditableContact): ContactEdit {
  const next = contactColumns(form)
  const before = contactColumns(formFromContact(original))
  const edit: ContactEdit = { changes: {}, expected: {} }
  for (const column of EDITABLE_FIELDS) {
    if (sameValue(next[column], before[column])) continue
    edit.changes[column] = next[column]
    if (column !== "interests") {
      const loaded = original[column]
      edit.expected[column] = typeof loaded === "string" ? loaded : null
    }
  }
  return edit
}
