// ---------------------------------------------------------------------------
// What makes two contacts the same customer, and how the database says so.
//
// crm_contacts keeps three identifiers unique (migration 009):
//   - the WhatsApp address, compared by crm_whatsapp_key(whatsapp_phone);
//   - instagram_id;
//   - facebook_id.
// A second row for the same customer is refused with Postgres error 23505
// (unique violation). A row that points at a contact deleted by a merge is
// refused with 23503 (foreign key violation). The helpers here read those
// errors; the webhooks and forms decide what to do with them.
// ---------------------------------------------------------------------------

/** The error fields supabase-js returns (a PostgrestError) that are read here. */
export interface DbError {
  code?: string | null
  message?: string | null
  details?: string | null
  hint?: string | null
}

/** The unique indexes of crm_contacts, by the column each one guards. */
export const CONTACT_UNIQUE_INDEXES = {
  whatsapp_phone: "crm_contacts_whatsapp_key_unique",
  instagram_id: "crm_contacts_instagram_id_unique",
  facebook_id: "crm_contacts_facebook_id_unique",
} as const

export type ContactIdentifier = keyof typeof CONTACT_UNIQUE_INDEXES

/**
 * The key two WhatsApp addresses share when they are the same customer: the
 * TypeScript twin of the SQL function crm_whatsapp_key (migration 008),
 * which the unique index is built on. Both must give exactly the same result
 * for every input; change them together.
 *
 *   - a WhatsApp user id ("CO.2433…", "US.ENT.1181…": a customer who hides
 *     their number) whose part after the prefix is 16 digits or more keys to
 *     those digits, so it shares its key with the digits-only form it was once
 *     stored in. No phone has more than 15 digits, so it never takes a phone's
 *     key;
 *   - any other user id keys to itself, letters and prefix included, so two
 *     different ids never share a key and an id never takes a phone's key;
 *   - for everything else every character that is not 0-9 is dropped; 10
 *     digits starting with 3 (a Colombian mobile without its country code)
 *     get "57" in front; nothing left → null (the row is not indexed).
 *
 * So "+573001112233", "573001112233" and "3001112233" are one key, and
 * "52155…" and "+52155…" are one key. Every case is listed in
 * whatsapp-key-cases.ts, which the SQL test checks too.
 */
export function whatsappKey(address: string | null | undefined): string | null {
  if (address === null || address === undefined) return null
  // btrim(…, ' ') in the SQL: only spaces are trimmed.
  const v = String(address).replace(/^ +| +$/g, "")
  if (/^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/.test(v)) {
    const rest = v.replace(/^[A-Z]{2}\.(?:ENT\.)?/, "")
    return /^[0-9]{16,}$/.test(rest) ? rest : v
  }
  const digits = v.replace(/[^0-9]/g, "")
  if (digits === "") return null
  if (digits.length === 10 && digits.startsWith("3")) return "57" + digits
  return digits
}

/**
 * A name the system made up because the real one never came: "Instagram" +
 * "User 123456", "Facebook" + "User 123456", "Cliente" + "oculto …1234",
 * "Usuario …", a first name that is only a phone or digits, an empty first
 * name, or one of those words alone. TypeScript twin of the SQL function
 * crm_is_placeholder_name (migration 008), which the merge uses to keep the
 * real name of two copies; here it decides whether the name a Lead Ads form
 * brings may replace the contact's.
 */
export function isPlaceholderName(
  first: string | null | undefined,
  last: string | null | undefined
): boolean {
  const f = (first ?? "").trim()
  if (f === "") return true
  if (/^\+?\d{6,}$/.test(f)) return true
  const full = `${f} ${(last ?? "").trim()}`.trim()
  return (
    /^((instagram|facebook) user|cliente oculto|usuario)( |$)/i.test(full) ||
    /^(instagram|facebook|cliente|usuario)$/i.test(full)
  )
}

function errorCode(err: unknown): string | null {
  if (!err || typeof err !== "object") return null
  const code = (err as DbError).code
  return typeof code === "string" ? code : null
}

/** 23505: the row would repeat a value a unique index allows only once. */
export function isUniqueViolation(err: unknown): boolean {
  return errorCode(err) === "23505"
}

/** 23503: the row points at a row that does not exist (any more). */
export function isForeignKeyViolation(err: unknown): boolean {
  return errorCode(err) === "23503"
}

/**
 * Name of the constraint or index the error names, or null. Postgres puts it
 * in the message ('duplicate key value violates unique constraint "x"',
 * '... violates foreign key constraint "y"'); the details are read too.
 */
export function violatedConstraint(err: unknown): string | null {
  if (!err || typeof err !== "object") return null
  const { message, details } = err as DbError
  for (const text of [message, details]) {
    if (typeof text !== "string") continue
    const match = /constraint "([^"]+)"/.exec(text)
    if (match) return match[1]
  }
  return null
}

/**
 * Which identifier of crm_contacts a 23505 collided on, or null when the
 * error is something else (or names no index of crm_contacts).
 */
export function violatedContactIdentifier(err: unknown): ContactIdentifier | null {
  if (!isUniqueViolation(err)) return null
  const name = violatedConstraint(err)
  if (!name) return null
  const entry = Object.entries(CONTACT_UNIQUE_INDEXES).find(([, index]) => index === name)
  return entry ? (entry[0] as ContactIdentifier) : null
}

/** "23505: duplicate key value violates …", for logs (never for alerts). */
export function describeDbError(err: DbError | null | undefined): string {
  if (!err) return "sin detalle"
  return `${err.code || "sin código"}: ${err.message || "sin mensaje"}`
}

/**
 * What a database refusal means, in words for the shop's alerts. The raw
 * Postgres text (describeDbError) stays in the logs.
 */
export function dbErrorSummary(err: DbError | null | undefined): string {
  const code = err?.code ?? ""
  if (code === "23505") return "chocó con un contacto que ya existe y no se pudo encontrar"
  if (code === "23503") return "su contacto se fusionó o se borró mientras llegaba"
  if (code === "42501") return "la base de datos negó el permiso"
  if (code === "" || code.startsWith("PGRST")) {
    return "la base de datos no respondió o no confirmó el guardado"
  }
  return "la base de datos rechazó el guardado"
}
