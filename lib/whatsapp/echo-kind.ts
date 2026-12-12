// ---------------------------------------------------------------------------
// Was this echo typed by a person, or sent by the WhatsApp Business app itself?
//
// With coexistence every message that leaves the shop phone reaches us as an
// echo, including the app's automatic ones: the greeting, the away message and
// the auto-reply set up on a Click-to-WhatsApp ad. Telnyx marks all of them the
// same way (origin = whatsapp_business_app) and Meta's own echo webhook does
// not tell them apart either, so nothing in the payload says "automatic".
//
// Treating an automatic message as a person taking over silenced the bot for
// most new customers: between 11 and 12 Dec 2026, 15 new customers got one and
// the bot answered only 3. At night some waited ~15 h for a person.
//
// The rule, from every echo stored up to 12 Dec 2026 (20 automatic, 134 typed):
// an echo is automatic only when ALL of these hold.
//
//   1. It left within AUTO_MAX_SECONDS of a message from that customer.
//      Automatic ones: always 2–6 s. A person answering a new customer: never
//      under 20 s; the fastest typed echo of all was 8 s ("Hola claro que sí"),
//      a one-off text inside a running conversation.
//   2. It is long: at least AUTO_MIN_LENGTH characters. The automatic texts
//      have 95 and 330. Texts people repeat ("Hola buenos días", "Cómo podemos
//      ayudarte", a pasted price) are 49 at most.
//   3. The very same text already went to AUTO_MIN_OTHER_CUSTOMERS other
//      customers. Automatic texts repeat word for word (one went to 14
//      customers, the other to 6).
//
// Anything else counts as a person. Getting it wrong that way only costs what
// happened before this rule (the bot waits 30 min); getting it wrong the other
// way would have the bot talk over someone from the shop. Photos, audios and
// files are always a person: their placeholder text is short and in brackets.
// ---------------------------------------------------------------------------

export const AUTO_MAX_SECONDS = 10
export const AUTO_MIN_LENGTH = 60
export const AUTO_MIN_OTHER_CUSTOMERS = 2

/** What the echo looked like, gathered from the database. */
export interface EchoFacts {
  text: string
  /**
   * Seconds from the customer's latest message to this echo (both WhatsApp
   * timestamps). null when the customer wrote nothing in the last few seconds.
   */
  secondsAfterCustomer: number | null
  /** Other customers who already received exactly this text from the app. */
  sameTextOtherCustomers: number
}

/** A file sent from the phone is stored as "[image enviado desde el celular]". */
function isMediaPlaceholder(text: string): boolean {
  return /^\[[^\]]*\]$/.test(text.trim())
}

/**
 * Rule 2 alone: the only check that needs no database, so the others are
 * looked up just for texts that pass it.
 */
export function couldBeAutomatic(text: string): boolean {
  return !isMediaPlaceholder(text) && text.trim().length >= AUTO_MIN_LENGTH
}

export function isAutomaticEcho(facts: EchoFacts): boolean {
  const s = facts.secondsAfterCustomer
  return (
    s !== null &&
    s >= 0 &&
    s <= AUTO_MAX_SECONDS &&
    couldBeAutomatic(facts.text) &&
    facts.sameTextOtherCustomers >= AUTO_MIN_OTHER_CUSTOMERS
  )
}
