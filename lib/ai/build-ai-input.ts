// ---------------------------------------------------------------------------
// Build the input string we feed to the bot when a customer sends media.
//
// Customers don't always type text — they send a voice note, a photo of a
// damaged wheel, or a screenshot. The bot only handles strings, so we
// concatenate any available content (text, caption, transcription, vision
// caption) into a single prompt that gives the bot the context it needs.
//
// Returns null when there's nothing to respond to (e.g. an unsupported
// attachment we couldn't transcribe or caption).
// ---------------------------------------------------------------------------

import { deliveryByPart } from "@/lib/whatsapp/delivery-status"

export interface BuildAIInputParams {
  text?: string | null
  caption?: string | null
  transcription?: string | null
  visionCaption?: string | null
  mediaType?: string | null
  /** Caption of a post/reel the customer shared (IG/FB `title`). */
  sharedTitle?: string | null
}

export function buildAIInput(params: BuildAIInputParams): string | null {
  const { text, caption, transcription, visionCaption, mediaType } = params
  const { sharedTitle } = params
  const parts: string[] = []
  if (text) parts.push(text)
  if (caption) parts.push(caption)
  // A reel or post the customer shared from Instagram/Facebook arrives with
  // its caption. That text is usually OUR OWN post, so it tells the bot which
  // product the customer is asking about.
  if (sharedTitle) {
    parts.push(
      `[El cliente compartio una publicacion o reel. Texto de esa publicacion: "${sharedTitle}". Lo mas probable es que este preguntando por lo que se muestra ahi.]`
    )
  }
  if (transcription) {
    // For a video the audio track is whatever the reel says (or just music),
    // not the customer talking.
    parts.push(
      mediaType === "video"
        ? `[Video que envio el cliente. Esto es lo que se dice en el video; si no tiene sentido es solo musica, ignoralo]: ${transcription}`
        : `[Audio del cliente]: ${transcription}`
    )
  }
  if (visionCaption) parts.push(`[Imagen que envio el cliente]: ${visionCaption}`)
  if (parts.length === 0 && mediaType) {
    parts.push(mediaPlaceholder(mediaType))
  }
  return parts.length ? parts.join("\n") : null
}

// ---------------------------------------------------------------------------
// Ad context
// ---------------------------------------------------------------------------

/** The part of an ad referral the bot needs (WhatsApp, Instagram, Messenger). */
export interface AdReferral {
  headline?: string | null
  body?: string | null
}

/**
 * Tell the bot which ad the customer tapped, and that its first answer must
 * be about what THAT ad offers. Works for any ad with no per-campaign setup:
 * Meta attaches the ad's own text to the customer's first message.
 *
 * Returns "" when there is no referral.
 */
export function buildAdContext(
  referral: AdReferral | null | undefined,
  fallbackHeadline = "anuncio de Veloce"
): string {
  if (!referral) return ""
  const headline = referral.headline?.trim() || fallbackHeadline
  const body = referral.body?.trim()
  const adText = body
    ? ` Texto del anuncio: "${body.length > 900 ? body.slice(0, 900) + "..." : body}".`
    : ""
  return (
    `[Contexto: el cliente llego desde el anuncio "${headline}".${adText} ` +
    `Tu respuesta debe ser sobre lo que ofrece ESE anuncio, aunque el cliente solo escriba "hola", "info" o "precio": ` +
    `si el anuncio es de un producto, da de una vez su precio del catalogo, sus datos clave y sus tallas; ` +
    `si es de una categoria o de varias marcas, da el rango de precios de esas marcas o categoria en el catalogo y dos o tres opciones concretas con precio. ` +
    `No le preguntes que busca: ya lo sabes por el anuncio. Si el anuncio menciona un precio distinto al del catalogo, vale el del catalogo.]\n\n`
  )
}

// ---------------------------------------------------------------------------
// Conversation history
// ---------------------------------------------------------------------------

/** The columns of crm_interactions the history is built from. */
export const HISTORY_COLUMNS =
  "direction, body, media_type, media_caption, transcription, vision_caption, channel_message_id, channel_metadata, occurred_at"

export interface HistoryRow {
  direction: string
  body: string | null
  media_type?: string | null
  media_caption?: string | null
  transcription?: string | null
  vision_caption?: string | null
  channel_message_id?: string | null
  /**
   * Holds `referral` on the message that arrived from an ad, and `automated`
   * on what the WhatsApp Business app sent by itself.
   */
  channel_metadata?: unknown
  occurred_at?: string | null
}

/**
 * How a message the WhatsApp Business app sent by itself (greeting, away
 * message, an ad's auto-reply) reaches the bot. Without it the bot took the
 * greeting for something it had said and either repeated it or answered as if
 * the customer had not just been greeted.
 */
export const APP_AUTOMATIC_MESSAGE_LABEL =
  "[Mensaje automatico de la app WhatsApp Business: le llego al cliente apenas escribio. No lo escribiste tu y el cliente ya lo leyo: no repitas lo que dice]"

/**
 * How a message WhatsApp did not deliver reaches the bot (and the follow-up
 * writer). Without it they took for read what the customer never got, and
 * answered as if the price or the photo had already been given.
 */
export const NOT_DELIVERED_LABEL =
  "[Este mensaje NO le llego al cliente: WhatsApp no lo entrego, asi que el cliente no lo ha leido]"
export const PHOTO_NOT_DELIVERED_LABEL =
  "[La foto del producto que enviaste con este mensaje NO le llego al cliente]"

function isAppAutomaticMessage(row: HistoryRow): boolean {
  return (
    !!row.channel_metadata &&
    typeof row.channel_metadata === "object" &&
    (row.channel_metadata as { automated?: unknown }).automated === true
  )
}

/**
 * Turn stored interactions (newest first, as queried) into the chronological
 * message list the model receives.
 *
 * History used to be built from `body` alone, which is empty for every voice
 * note and photo — so a customer who gave their size and budget by audio was
 * asked for them again one message later. Now each turn carries its
 * transcription / image description too.
 *
 * `currentMessageId` drops the message being answered right now: it is
 * already saved when history is read, and it is sent to the model separately.
 */
export function toConversationHistory(
  rows: HistoryRow[],
  currentMessageId?: string
): { role: "user" | "assistant"; content: string }[] {
  const history: { role: "user" | "assistant"; content: string }[] = []
  for (const row of [...rows].reverse()) {
    if (currentMessageId && row.channel_message_id === currentMessageId) continue

    if (row.direction !== "inbound") {
      if (isAppAutomaticMessage(row)) {
        if (row.body) {
          history.push({
            role: "assistant",
            content: `${APP_AUTOMATIC_MESSAGE_LABEL}: ${row.body}`,
          })
        }
        continue
      }
      // A voice note sent by the team has no body: carry what was said (or at
      // least that something was said) so the bot does not contradict it.
      const spoken =
        row.media_type === "audio"
          ? row.transcription
            ? `[Nota de voz enviada por un asesor de Veloce al cliente]: ${row.transcription}`
            : "[Un asesor de Veloce le envio una nota de voz al cliente; no conoces su contenido. Si el cliente se refiere a ella y no puedes responder con certeza, usa [ASESOR: ...]]"
          : null
      const content = [row.body, spoken].filter(Boolean).join("\n")
      if (!content) continue
      // The text and the photo are judged apart: both can fail, or one only.
      // A part resent successfully counts as received.
      const delivery = deliveryByPart(row.channel_metadata)
      let shown = content
      if (delivery.message?.state === "failed") shown = `${NOT_DELIVERED_LABEL}: ${shown}`
      if (delivery.photo?.state === "failed") shown = `${shown}\n${PHOTO_NOT_DELIVERED_LABEL}`
      history.push({ role: "assistant", content: shown })
      continue
    }

    const mediaCaption =
      row.media_caption && row.media_caption !== row.body
        ? row.media_caption
        : null
    const content =
      buildAIInput({
        text: row.body,
        // A shared post's caption is stored in media_caption for video/image.
        sharedTitle: mediaCaption,
        transcription: row.transcription,
        visionCaption: row.vision_caption,
        // No mediaType fallback: the "ask them to describe it" placeholder is
        // an instruction for the live turn, not something to replay.
        mediaType: row.transcription ? row.media_type : null,
      }) ?? (row.media_type ? `[El cliente envio un archivo: ${row.media_type}]` : null)
    // The ad the customer came from arrives only on their first message.
    // Keep it attached to that turn so later answers still know the ad.
    const referral =
      row.channel_metadata && typeof row.channel_metadata === "object"
        ? ((row.channel_metadata as { referral?: AdReferral }).referral ?? null)
        : null
    const adContext = buildAdContext(referral)
    if (content || adContext) {
      history.push({ role: "user", content: adContext + (content ?? "") })
    }
  }
  return history
}

/**
 * Human-readable version of the same content, for the operator's alerts and
 * for buying-intent detection.
 *
 * These two used to be fed the raw `text` field alone, which is empty for
 * every voice note, photo and video — so the phone alert arrived blank and the
 * hot-lead detector never fired on media. A voice note saying "quiero separar
 * la Orbea" produced no 🔥 and a notification with nothing in the body.
 */
export function describeInbound(params: BuildAIInputParams): string {
  const { text, caption, transcription, visionCaption, mediaType, sharedTitle } =
    params
  const parts: string[] = []
  if (text) parts.push(text)
  if (caption) parts.push(caption)
  if (sharedTitle) {
    parts.push(
      `🔁 Compartió la publicación: "${sharedTitle.length > 140 ? sharedTitle.slice(0, 140) + "..." : sharedTitle}"`
    )
  }
  if (transcription) parts.push(`🎤 "${transcription}"`)
  if (visionCaption) parts.push(`📷 ${visionCaption}`)
  if (parts.length === 0) {
    switch (mediaType) {
      case "video":
        return "🎬 Envió un video"
      case "image":
        return "📷 Envió una foto"
      case "sticker":
        return "😀 Envió un sticker"
      case "audio":
        return "🎤 Envió una nota de voz (no se pudo transcribir)"
      case "document":
        return "📄 Envió un documento"
      default:
        return mediaType ? `Envió un archivo (${mediaType})` : "Mensaje nuevo"
    }
  }
  return parts.join(" — ")
}

/**
 * Note for the bot when a customer sends media we couldn't turn into text.
 * Keep it instructive (tell the bot what to DO) so it never flatly answers
 * "no puedo ver imágenes" — especially for shared reels/stories, which are
 * videos, not images.
 */
function mediaPlaceholder(mediaType: string): string {
  switch (mediaType) {
    case "video":
      return "[El cliente compartio un video (posiblemente un reel o una historia de Instagram). No puedes verlo; preguntale amablemente de que se trata o en que puedes ayudarle.]"
    case "image":
    case "sticker":
      return "[El cliente envio una imagen que no se pudo procesar. Pidele amablemente que la describa o la reenvie.]"
    case "audio":
      return "[El cliente envio un audio que no se pudo transcribir. Pidele que escriba su mensaje.]"
    default:
      return `[El cliente envio un archivo de tipo ${mediaType} que no puedes abrir. Preguntale en que puedes ayudarle.]`
  }
}
