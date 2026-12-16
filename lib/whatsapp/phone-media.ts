// ---------------------------------------------------------------------------
// A file the shop sent BY HAND from the WhatsApp Business app on the phone.
//
// Telnyx echoes such a message back to us (coexistence) WITHOUT a media URL, so
// there is nothing to download, look at or transcribe. All we ever learn is the
// kind, and whatever caption came with it.
//
// One module for the whole round trip, because the string is written in one
// place and read in three. It used to live only as a literal in telnyx.ts, and
// two readers re-parsed it with two different regexes that already disagreed:
// a one-word change there ("enviado" -> "enviada", or translating WhatsApp's
// type name) would have put the bot back to reading the placeholder as the
// asesor's own words, with every test still green — each one hardcoded the
// string on its own side. Same reasoning as `whatsapp-key-cases.ts`.
// ---------------------------------------------------------------------------

/**
 * The kinds WhatsApp sends as a file, i.e. the ones Telnyx puts under a key of
 * the same name in the webhook body. Anything else (a location, a contact
 * card, a reaction) carries no key, so only `body.type` names it.
 */
export const PHONE_MEDIA_KINDS = [
  "image",
  "audio",
  "video",
  "document",
  "sticker",
] as const

export type PhoneMediaKind = (typeof PHONE_MEDIA_KINDS)[number]

/** What goes in `body` when a file left the phone with no caption. */
export function phoneMediaPlaceholder(type?: string | null): string {
  return `[${type || "archivo"} enviado desde el celular]`
}

/**
 * The kind back out of such a body, or null for anything else. Anchored on the
 * whole string: a customer who pastes a WhatsApp chat export starts their
 * message with "[3/7, 4:44 p. m.] ..." (one such message in the whole table),
 * and the bot's own labels are bracketed too.
 */
export function phoneMediaKind(body?: string | null): string | null {
  // Spelled out rather than \p{L}: this project still compiles to ES5.
  const match = /^\[\s*([a-zA-ZáéíóúñÁÉÍÓÚÑ_]+)\s+enviado desde el celular\s*\]$/.exec(
    (body ?? "").trim()
  )
  return match ? match[1].toLowerCase() : null
}

/**
 * Whether the bot must step back instead of answering over it.
 *
 * A voice note or a video carries no visible context at all, and a document
 * from a bike shop is a quote — prices, components, delivery — which is the
 * content a bot is most likely to contradict while feeling certain. In the five
 * days of coexistence every document sent from the phone (5 of 5) was followed
 * by a customer reply, the highest rate of any kind.
 *
 * A photo is different: the conversation around it usually says what it shows,
 * so the bot answers with a label telling it to hand over when the customer
 * asks about the photo itself.
 */
export function blocksAnAnswer(kind: string | null | undefined): boolean {
  if (!kind) return false
  return ["audio", "voice", "voz", "video", "document", "archivo", "location", "contacts"].includes(
    kind.toLowerCase()
  )
}

/** How a person is told about it, for the operator's alert. */
export function phoneMediaName(kind: string | null | undefined): string {
  switch ((kind ?? "").toLowerCase()) {
    case "audio":
    case "voice":
    case "voz":
      return "una nota de voz"
    case "video":
      return "un video"
    case "image":
      return "una foto"
    case "document":
      return "un documento"
    case "sticker":
      return "un sticker"
    case "location":
      return "una ubicacion"
    case "contacts":
      return "un contacto"
    default:
      return "un archivo"
  }
}
