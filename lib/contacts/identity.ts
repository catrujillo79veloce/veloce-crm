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
 *   - every character that is not 0-9 is dropped;
 *   - 10 digits starting with 3 (a Colombian mobile without its country code)
 *     get "57" in front;
 *   - nothing left → null (the row is not indexed).
 *
 * So "+573001112233", "573001112233" and "3001112233" are one key; so are
 * "52155…" and "+52155…"; and a WhatsApp user id ("CO.2433…", a customer who
 * hides their number) shares its key with the digits-only form it was once
 * stored in. Those ids have 16 digits or more and no phone has more than 15,
 * so an id never takes a phone's key.
 */
export function whatsappKey(address: string | null | undefined): string | null {
  if (address === null || address === undefined) return null
  const digits = String(address).replace(/[^0-9]/g, "")
  if (digits === "") return null
  if (digits.length === 10 && digits.startsWith("3")) return "57" + digits
  return digits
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

/** "23505: duplicate key value violates …", for logs and alerts. */
export function describeDbError(err: DbError | null | undefined): string {
  if (!err) return "sin detalle"
  return `${err.code || "sin código"}: ${err.message || "sin mensaje"}`
}
