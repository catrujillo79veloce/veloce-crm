// ---------------------------------------------------------------------------
// What the operator types in a contact search, as PostgREST filters.
//
// One filter per word, and every word has to match somewhere: "Juan Pérez" is
// first_name "Juan" + last_name "Pérez", so the whole phrase never sits in a
// single column. Characters that mean something to PostgREST's or=() syntax
// are dropped — a comma typed in the box used to break the query.
// ---------------------------------------------------------------------------

const SEARCHED_COLUMNS = [
  "first_name",
  "last_name",
  "email",
  "phone",
  "whatsapp_phone",
  "instagram_id",
  "facebook_id",
]

const MAX_WORDS = 5

/**
 * The digits to look for when what was typed is a phone, however it was
 * written ("+57 300 000 0101", "300-000-0101"), or null. Without Colombia's
 * 57: numbers are saved both with it and without.
 */
export function phoneDigits(query: string): string | null {
  if (!/^[\d\s()+.-]+$/.test(query)) return null
  const digits = query.replace(/\D/g, "")
  if (digits.length < 4) return null
  return /^57\d{10}$/.test(digits) ? digits.slice(2) : digits
}

export function contactSearchFilters(query: string): string[] {
  return (phoneDigits(query) ?? query)
    .replace(/[,()"'\\%*:]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, MAX_WORDS)
    .map((word) =>
      SEARCHED_COLUMNS.map((column) => `${column}.ilike.%${word}%`).join(",")
    )
}
