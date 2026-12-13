// ---------------------------------------------------------------------------
// Saving the contact form and the quick status change (app/actions/contacts.ts
// calls these with the user's session; tests call them with a fake).
//
// Every refusal comes back in Spanish, never with Postgres's text:
//   - 23505: another contact already has that WhatsApp → name it, link to it;
//   - the contact is gone (merged into another copy, or deleted) → say so and
//     link to the contact that kept its history;
//   - a field the user changed was changed by someone else meanwhile (a merge,
//     a teammate) → nothing is saved, reload.
// ---------------------------------------------------------------------------

import type { SupabaseClient } from "@supabase/supabase-js"
import { isUniqueViolation } from "@/lib/contacts/identity"
import { findContactWithWhatsApp, whatsappTakenMessage } from "@/lib/contacts/form-conflicts"
import { mergedInto } from "@/lib/contacts/merged-into"
import {
  contactEdit,
  newContactRow,
  type ContactFormData,
  type EditableContact,
} from "@/lib/contacts/contact-form"
import type { ContactStatus } from "@/lib/types"

export interface SaveContactResult {
  success: boolean
  id?: string
  error?: string
  /**
   * The other contact the error is about (the one that already has that
   * WhatsApp, or the one this contact was merged into): the form links to it.
   */
  existingContactId?: string
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export const CHANGED_MEANWHILE =
  "Alguien cambió este contacto mientras lo editabas (quizá se fusionó con otra copia del cliente) y tus cambios no se guardaron. Recarga la página y vuelve a hacerlos."

/** The form's own checks; null when it can be saved. */
export function contactFormProblem(form: ContactFormData): string | null {
  if (!form.first_name?.trim()) return "El nombre es obligatorio"
  if (form.email && !EMAIL.test(form.email)) return "El formato de correo no es valido"
  return null
}

/**
 * Saving hit a unique index of crm_contacts. The form only writes
 * whatsapp_phone among the unique identifiers, so it names the contact that
 * already has that WhatsApp; never Postgres's text.
 */
async function alreadyExistsResult(
  supabase: SupabaseClient,
  whatsappPhone: unknown,
  excludeId?: string
): Promise<SaveContactResult> {
  if (typeof whatsappPhone !== "string" || !whatsappPhone) {
    return {
      success: false,
      error: "Ya existe otro contacto con esos datos (búscalo en Contactos o fusiónalos).",
    }
  }
  const existing = await findContactWithWhatsApp(supabase, whatsappPhone, excludeId)
  return {
    success: false,
    error: whatsappTakenMessage(existing),
    existingContactId: existing?.id,
  }
}

/** Any other failed save, in Spanish (the raw error is logged by the caller). */
export function saveFailedMessage(
  error: { code?: string | null; message?: string | null },
  fallback: string
): string {
  if (error.code === "42501" || /row-level security/i.test(error.message ?? "")) {
    return "No tienes permiso para guardar contactos."
  }
  return `${fallback} Intenta de nuevo.`
}

/** Create a contact from the form; its id on success. */
export async function insertContact(
  supabase: SupabaseClient,
  form: ContactFormData
): Promise<SaveContactResult> {
  const problem = contactFormProblem(form)
  if (problem) return { success: false, error: problem }

  const row = newContactRow(form)
  const { data, error } = await supabase.from("crm_contacts").insert(row).select("id").single()
  if (error || !data) {
    console.error("createContact error:", error)
    if (isUniqueViolation(error)) return alreadyExistsResult(supabase, row.whatsapp_phone)
    return {
      success: false,
      error: saveFailedMessage(error ?? {}, "No se pudo crear el contacto."),
    }
  }
  return { success: true, id: (data as { id: string }).id }
}

/**
 * Save an edit: only the fields the user changed (against `original`, the
 * contact as the form loaded it), and only while each still holds the value
 * the form loaded.
 */
export async function saveContactEdit(
  supabase: SupabaseClient,
  id: string,
  form: ContactFormData,
  original: EditableContact
): Promise<SaveContactResult> {
  const problem = contactFormProblem(form)
  if (problem) return { success: false, error: problem }

  const { changes, expected } = contactEdit(form, original)
  if (Object.keys(changes).length === 0) return { success: true }

  let query = supabase
    .from("crm_contacts")
    .update({ ...changes, updated_at: new Date().toISOString() })
    .eq("id", id)
  for (const [column, value] of Object.entries(expected)) {
    query = value === null ? query.is(column, null) : query.eq(column, value)
  }
  const { data: updated, error } = await query.select("id")

  if (error) {
    console.error("updateContact error:", error)
    if (isUniqueViolation(error)) return alreadyExistsResult(supabase, changes.whatsapp_phone, id)
    return {
      success: false,
      error: saveFailedMessage(error, "No se pudieron guardar los cambios."),
    }
  }
  if (updated && updated.length > 0) return { success: true }

  // Nothing matched: either the contact is gone (most likely merged into
  // another copy of the customer while the form was open) or one of the
  // fields the user changed no longer holds what the form loaded.
  const { data: still, error: lookupError } = await supabase
    .from("crm_contacts")
    .select("id")
    .eq("id", id)
    .maybeSingle()
  if (lookupError) console.error("updateContact lookup error:", lookupError)
  if (still || lookupError) return { success: false, error: CHANGED_MEANWHILE }

  const keeper = await mergedInto(supabase, id)
  return {
    success: false,
    error: keeper
      ? "Este contacto se fusionó con otro mientras lo editabas y los cambios no se guardaron. Abre el otro contacto y vuelve a hacerlos."
      : "Este contacto ya no existe; los cambios no se guardaron.",
    existingContactId: keeper ?? undefined,
  }
}

export interface StatusResult {
  success: boolean
  error?: string
  /** The status went to the contact this one was merged into (its id). */
  appliedTo?: string
}

/**
 * The quick status change. On a contact merged away meanwhile, "No contactar"
 * is carried to the contact that kept the customer (stopping contact is always
 * right for the same person); any other status is refused, as the surviving
 * contact may hold a "No contactar" the user has not seen.
 */
export async function setContactStatus(
  supabase: SupabaseClient,
  id: string,
  status: ContactStatus
): Promise<StatusResult> {
  const write = (contactId: string) =>
    supabase
      .from("crm_contacts")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("id", contactId)
      .select("id")

  const { data, error } = await write(id)
  if (error) {
    console.error("updateContactStatus error:", error)
    return { success: false, error: saveFailedMessage(error, "No se pudo cambiar el estado.") }
  }
  if (data && data.length > 0) return { success: true }

  const keeper = await mergedInto(supabase, id)
  if (!keeper) {
    return { success: false, error: "Este contacto ya no existe. Recarga la página." }
  }
  if (status !== "do_not_contact") {
    return {
      success: false,
      error:
        "Este contacto se fusionó con otro y el estado no cambió. Recarga la página y cámbialo en el contacto que quedó.",
    }
  }
  const { data: kept, error: keeperError } = await write(keeper)
  if (keeperError || !kept || kept.length === 0) {
    console.error("updateContactStatus keeper error:", keeperError)
    return {
      success: false,
      error:
        'Este contacto se fusionó con otro y no se pudo marcar "No contactar". Recarga la página y márcalo en el contacto que quedó.',
    }
  }
  return { success: true, appliedTo: keeper }
}
