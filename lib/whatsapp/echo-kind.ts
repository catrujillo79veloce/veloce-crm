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
// The rule, from every echo stored up to 13 Dec 2026 (29 automatic, 138
// typed): an echo is automatic only when ALL of these hold.
//
//   1. The conversation is just starting: in the 24 h before, nothing went to
//      this customer on WhatsApp (except the app's own automatic messages) and
//      the customer wrote nothing older than OPENING_GRACE_SECONDS. All 29
//      automatic ones; none of the 138 typed (people answer after the bot or
//      after 20 s or more).
//   2. It left within AUTO_MAX_SECONDS of the customer's FIRST message of that
//      start. The app answers the first one: automatic ones always 2–6 s after
//      it, even when the customer sent more in between. A person answering a
//      new customer: never under 20 s; the fastest typed echo of all was 8 s,
//      inside a running chat. (Counting from the customer's LATEST message let
//      a quick reply to a burst of messages pass for automatic.)
//   3. It is long: at least AUTO_MIN_LENGTH characters. The automatic texts
//      have 95 and 330. People's texts that fast or that repeated: 49 at most.
//
// Anything else counts as a person and pauses the bot. Wrongly pausing costs
// what happened before this rule (the bot waits out the takeover window);
// wrongly not pausing
// has the bot talk over someone from the shop, which rules 1 and 2 make
// require a long reply typed or picked within 8 s of a brand-new customer's
// first message. Photos, audios and files are always a person: their
// placeholder text is short and in brackets.
//
// The same text repeating across customers was a fourth condition at first. It
// protected nothing the first two do not (a saved quick reply repeats too) and
// cost the first customers of every new ad's welcome message, so it is gone.
// ---------------------------------------------------------------------------

/** Automatic ones: 2–6 s. 8 leaves room without reaching a fast person. */
export const AUTO_MAX_SECONDS = 8
export const AUTO_MIN_LENGTH = 60
/** A burst of messages from the customer still counts as the start. */
export const OPENING_GRACE_SECONDS = 30
export const OPENING_LOOKBACK_HOURS = 24

/** What the echo looked like, gathered from the database. */
export interface EchoFacts {
  text: string
  /** Rule 1: the conversation is just starting. */
  conversationOpening: boolean
  /**
   * Seconds from the customer's first message of this start (rule 1) to this
   * echo, both WhatsApp timestamps. null when no such message is known.
   */
  secondsAfterCustomer: number | null
}

/** A file sent from the phone is stored as "[image enviado desde el celular]". */
function isMediaPlaceholder(text: string): boolean {
  return /^\[[^\]]*\]$/.test(text.trim())
}

/**
 * Rule 3 alone: the only check that needs no database, so the others are
 * looked up just for texts that pass it.
 */
export function couldBeAutomatic(text: string): boolean {
  return !isMediaPlaceholder(text) && text.trim().length >= AUTO_MIN_LENGTH
}

export function isAutomaticEcho(facts: EchoFacts): boolean {
  const s = facts.secondsAfterCustomer
  return (
    facts.conversationOpening &&
    s !== null &&
    s >= 0 &&
    s <= AUTO_MAX_SECONDS &&
    couldBeAutomatic(facts.text)
  )
}
