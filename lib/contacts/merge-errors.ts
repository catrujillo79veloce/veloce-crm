// ---------------------------------------------------------------------------
// What the merge dialog tells the team when crm_merge_contacts fails, and what
// a send from the inbox answers when its chat was merged away.
//
// The function runs in one transaction: when the database answers with an
// error, nothing changed. Postgres's own text (English, technical) is logged,
// never shown.
// ---------------------------------------------------------------------------

import type { SupabaseClient } from "@supabase/supabase-js"
import { mergeBlockedMessage, type IdentifierChannel } from "@/lib/contacts/merge-preview"
import { mergedInto } from "@/lib/contacts/merged-into"

const CHANNELS: readonly IdentifierChannel[] = ["WhatsApp", "Instagram", "Facebook"]

export interface MergeFailure {
  status: number
  error: string
}

interface DbError {
  code?: string
  message?: string
  details?: string | null
  hint?: string | null
}

const BUSY_CODES = new Set([
  "55P03", // lock_not_available (lock_timeout)
  "40P01", // deadlock_detected
  "40001", // serialization_failure
  "57014", // query_canceled (statement_timeout)
])

export function mergeFailure(err: DbError | null | undefined): MergeFailure {
  const code = err?.code ?? ""
  const text = [err?.message, err?.details, err?.hint].filter(Boolean).join(" ")

  if (code === "42501" || /permiso denegado|permission denied/i.test(text)) {
    return { status: 403, error: "No tienes permiso para fusionar contactos." }
  }
  if (code === "PGRST202" || code === "42883") {
    return {
      status: 503,
      error:
        "La fusión todavía no está instalada en la base de datos. No se cambió nada.",
    }
  }
  if (code === "22P02") {
    return { status: 400, error: "Uno de los contactos no es válido. No se cambió nada." }
  }
  if (code === "23505") {
    return {
      status: 409,
      error:
        "No se pudo fusionar: otro contacto ya tiene ese WhatsApp, Instagram o Facebook. No se cambió nada.",
    }
  }
  if (code === "23503") {
    return {
      status: 409,
      error:
        "No se pudo fusionar porque llegó información nueva de uno de los contactos. No se cambió nada; intenta otra vez.",
    }
  }
  if (BUSY_CODES.has(code)) {
    return {
      status: 409,
      error:
        "Uno de los contactos está ocupado en este momento (quizá llegó un mensaje). No se cambió nada; intenta de nuevo en unos segundos.",
    }
  }
  // Raised by the function itself, so its wording counts: plpgsql's default
  // P0001, and the codes migration 008 gives its own errors (22023
  // invalid_parameter_value for "consigo mismo" / missing ids, P0002
  // no_data_found for a contact that is gone). Any other code is a real
  // database error, whatever its text says.
  const raised = code === "" || code === "P0001" || code === "P0002" || code === "22023"
  const differing = raised ? /tienen (WhatsApp|Instagram|Facebook) diferentes/i.exec(text) : null
  if (differing) {
    // The same words, and the same way out, as the dialog's preview.
    const channel = CHANNELS.find((c) => c.toLowerCase() === differing[1].toLowerCase()) ?? "WhatsApp"
    return { status: 409, error: `${mergeBlockedMessage([channel])} No se cambió nada.` }
  }
  if (raised && /consigo mismo|mismo contacto|same contact|distinct|distint/i.test(text)) {
    return { status: 400, error: "No puedes fusionar un contacto consigo mismo." }
  }
  if (code === "P0002" || (raised && /no existe|no encontrad|not found|missing/i.test(text))) {
    return {
      status: 404,
      error:
        "Uno de los dos contactos ya no existe (quizá ya se fusionó). Recarga la página. No se cambió nada.",
    }
  }
  if (code === "22023") {
    return { status: 400, error: "Uno de los contactos no es válido. No se cambió nada." }
  }
  return {
    status: 500,
    error:
      "No se pudo completar la fusión. Recarga la página y revisa los contactos antes de intentar de nuevo.",
  }
}

export const CHAT_MERGED_MESSAGE =
  "Este chat se fusionó con otro; recarga la bandeja para responder."

/**
 * A send from the inbox (app/api/{whatsapp,instagram,facebook}/send) found no
 * contact. When it was merged into another copy of the customer while the
 * inbox still showed it, a 409 that says so: the message is not sent to the
 * other contact behind the operator's back, and the composer keeps the text.
 * Otherwise the 404 as before.
 */
export async function missingChatFailure(
  supabase: Pick<SupabaseClient, "rpc">,
  contactId: unknown
): Promise<MergeFailure> {
  const keeper = typeof contactId === "string" ? await mergedInto(supabase, contactId) : null
  return keeper
    ? { status: 409, error: CHAT_MERGED_MESSAGE }
    : { status: 404, error: "Contacto no encontrado" }
}
