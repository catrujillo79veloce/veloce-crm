// ---------------------------------------------------------------------------
// Telnyx as a WhatsApp transport.
//
// Why: "coexistence" — the bot answering on the SAME number the shop uses in
// the WhatsApp Business app — can only be set up through a Meta partner.
// Telnyx is one; it relays that number's messages to us and sends ours.
//
// This module only translates. Inbound Telnyx events become the same
// ParsedWhatsAppMessage the Meta webhook produces, so the whole pipeline
// (CRM, bot, alerts, agenda) is shared.
//
// Configuration (nothing here runs until these are set):
//   TELNYX_API_KEY            — API key, for sending and media download
//   TELNYX_PUBLIC_KEY         — base64 Ed25519 key, to verify webhooks
//   TELNYX_WHATSAPP_NUMBER    — the shop's number in E.164 (+57...)
//   TELNYX_MESSAGING_PROFILE_ID (optional)
//   WHATSAPP_PROVIDER=telnyx  — makes Telnyx the default for alerts,
//                               follow-ups and other bot-initiated sends
//
// NOTE: written from Telnyx's documentation, before an account existed. The
// field names are read defensively; the first real webhook should be checked
// against parseTelnyxWebhook.
// ---------------------------------------------------------------------------

import crypto from "node:crypto"
import type {
  MessageReferral,
  ParsedWhatsAppMessage,
  SendResult,
  WhatsAppMediaKind,
} from "@/lib/integrations/whatsapp"

const API_BASE = "https://api.telnyx.com/v2"
const SIGNATURE_TOLERANCE_SECONDS = 5 * 60
/** DER prefix that turns a raw 32-byte Ed25519 key into an SPKI public key. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")

function toE164(phone: string): string {
  const digits = phone.replace(/\D/g, "")
  return digits ? `+${digits}` : ""
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function sendTelnyx(
  to: string,
  whatsappMessage: Record<string, unknown>
): Promise<SendResult> {
  const apiKey = process.env.TELNYX_API_KEY
  const from = process.env.TELNYX_WHATSAPP_NUMBER
  if (!apiKey || !from) {
    console.error("[Telnyx] Missing TELNYX_API_KEY or TELNYX_WHATSAPP_NUMBER")
    return { ok: false, error: "Credenciales de Telnyx no configuradas" }
  }

  try {
    const response = await fetch(`${API_BASE}/messages/whatsapp`, {
      // Like Meta's sends: a hung request must not eat the whole function
      // (60 s), losing the rest of a follow-up run or campaign.
      signal: AbortSignal.timeout(15_000),
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: toE164(from),
        to: toE164(to),
        whatsapp_message: whatsappMessage,
        ...(process.env.TELNYX_MESSAGING_PROFILE_ID
          ? { messaging_profile_id: process.env.TELNYX_MESSAGING_PROFILE_ID }
          : {}),
      }),
    })

    const raw = await response.text()
    if (!response.ok) {
      console.error("[Telnyx] Send failed:", response.status, raw)
      return { ok: false, ...parseTelnyxError(raw, response.status) }
    }

    let messageId: string | undefined
    try {
      messageId = JSON.parse(raw)?.data?.id
    } catch {
      // A 2xx with an unreadable body still means the message was accepted.
    }
    return { ok: true, messageId }
  } catch (error) {
    // Timeout (AbortSignal) or network failure: either way it did not go out
    // as far as we can tell.
    console.error("[Telnyx] Send exception:", error)
    return { ok: false, error: "Error de red contactando a Telnyx" }
  }
}

function parseTelnyxError(
  raw: string,
  status: number
): { error: string; errorCode?: number | string } {
  try {
    const first = JSON.parse(raw)?.errors?.[0]
    const code = first?.code
    const detail: string = first?.detail ?? first?.title ?? ""
    if (/24.?hour|window|re-?engagement/i.test(detail)) {
      return {
        errorCode: code,
        error:
          "Pasaron mas de 24h desde el ultimo mensaje del cliente. WhatsApp solo permite plantillas aprobadas fuera de esa ventana.",
      }
    }
    if (detail) return { errorCode: code, error: `Telnyx: ${detail}` }
  } catch {
    // fall through
  }
  return { error: `HTTP ${status} desde Telnyx` }
}

export function sendTelnyxWhatsAppText(
  to: string,
  message: string
): Promise<SendResult> {
  return sendTelnyx(to, {
    type: "text",
    text: { body: message, preview_url: false },
  })
}

export function sendTelnyxWhatsAppMedia(
  to: string,
  kind: "image" | "video" | "audio" | "document",
  link: string,
  caption?: string,
  filename?: string
): Promise<SendResult> {
  const media: Record<string, unknown> = { link }
  if (caption && kind !== "audio") media.caption = caption
  if (kind === "document" && filename) media.filename = filename
  return sendTelnyx(to, { type: kind, [kind]: media })
}

// ---------------------------------------------------------------------------
// Webhook signature
// ---------------------------------------------------------------------------

/**
 * Verify a Telnyx webhook: Ed25519 over "<timestamp>|<raw body>", and the
 * timestamp must be recent. Fails closed on any malformed input.
 */
export function verifyTelnyxSignature(params: {
  rawBody: string
  signature: string | null
  timestamp: string | null
  publicKey: string | undefined
  now?: Date
}): boolean {
  const { rawBody, signature, timestamp, publicKey } = params
  if (!signature || !timestamp || !publicKey) return false

  const ts = Number(timestamp)
  const nowSeconds = (params.now ?? new Date()).getTime() / 1000
  if (!Number.isFinite(ts)) return false
  if (Math.abs(nowSeconds - ts) > SIGNATURE_TOLERANCE_SECONDS) return false

  try {
    const rawKey = Buffer.from(publicKey, "base64")
    if (rawKey.length !== 32) return false
    const key = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
      format: "der",
      type: "spki",
    })
    return crypto.verify(
      null,
      Buffer.from(`${timestamp}|${rawBody}`),
      key,
      Buffer.from(signature, "base64")
    )
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Webhook parsing
// ---------------------------------------------------------------------------

/** A message someone on the team sent from the WhatsApp Business app. */
export interface BusinessAppEcho {
  /** Customer who received it. */
  to: string
  text: string
  /** Stable id for de-duplication. */
  messageId: string
  occurredAt: string
}

export type TelnyxEvent =
  | { kind: "inbound"; message: ParsedWhatsAppMessage }
  | { kind: "echo"; echo: BusinessAppEcho }
  | { kind: "id_mapping"; telnyxId: string; whatsappId: string }
  | { kind: "ignored"; reason: string }

const MEDIA_KINDS: WhatsAppMediaKind[] = [
  "image",
  "audio",
  "video",
  "document",
  "sticker",
]

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

function phoneOf(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) return phoneOf(value[0])
  if (value && typeof value === "object") {
    return String((value as Json).phone_number ?? "")
  }
  return ""
}

function unixSeconds(body: Json, data: Json): string {
  const fromBody = Number(body?.timestamp)
  if (Number.isFinite(fromBody) && fromBody > 0) return String(Math.floor(fromBody))
  const parsed = Date.parse(String(data?.occurred_at ?? ""))
  return String(Math.floor((Number.isNaN(parsed) ? Date.now() : parsed) / 1000))
}

function extractReferral(r: Json | undefined): MessageReferral | undefined {
  if (!r || typeof r !== "object") return undefined
  const referral: MessageReferral = {
    source_type: typeof r.source_type === "string" ? r.source_type : "ad",
  }
  for (const key of [
    "source_id",
    "source_url",
    "headline",
    "body",
    "media_type",
    "image_url",
    "video_url",
    "thumbnail_url",
    "ctwa_clid",
  ] as const) {
    if (typeof r[key] === "string") referral[key] = r[key]
  }
  return referral
}

/** Translate one Telnyx webhook body into something the pipeline understands. */
export function parseTelnyxWebhook(webhook: Json): TelnyxEvent {
  const data: Json = webhook?.data ?? {}
  const payload: Json = data.payload ?? {}
  const body: Json = payload.body ?? {}
  const eventType = String(data.event_type ?? "")

  const payloadType = String(payload.type ?? "").toUpperCase()
  if (payloadType && payloadType !== "WHATSAPP") {
    return { kind: "ignored", reason: `not WhatsApp (${payloadType})` }
  }

  // --- Sent from the Business app by a person ---
  if (eventType === "message.echo") {
    const to = phoneOf(payload.to)
    const messageId = String(payload.id ?? body.foreign_id ?? body.id ?? "")
    if (!to || !messageId) return { kind: "ignored", reason: "echo without ids" }
    const text =
      body.text?.body ??
      (MEDIA_KINDS.find((k) => body[k])
        ? `[${body.type ?? "archivo"} enviado desde el celular]`
        : "")
    return {
      kind: "echo",
      echo: {
        to,
        text: String(text),
        messageId,
        occurredAt: new Date(Number(unixSeconds(body, data)) * 1000).toISOString(),
      },
    }
  }

  // --- A customer wrote ---
  if (eventType === "message.received") {
    const bodyType = String(body.type ?? "")
    if (bodyType === "edit" || bodyType === "revoke") {
      return { kind: "ignored", reason: `customer ${bodyType}` }
    }

    const phone = phoneOf(payload.from) || String(body.from ?? "")
    const messageId = String(payload.id ?? body.foreign_id ?? body.id ?? "")
    if (!phone || !messageId) {
      return { kind: "ignored", reason: "inbound without ids" }
    }

    const text: string =
      body.text?.body ??
      body.button?.text ??
      body.interactive?.button_reply?.title ??
      body.interactive?.list_reply?.title ??
      (typeof payload.text === "string" ? payload.text : "")

    const mediaKind = MEDIA_KINDS.find((k) => body[k])
    const m: Json | undefined = mediaKind ? body[mediaKind] : undefined
    const business = toE164(
      phoneOf(payload.to) || process.env.TELNYX_WHATSAPP_NUMBER || ""
    )
    // Telnyx usually hosts the file; otherwise it is fetched by media id.
    const hostedUrl: string | undefined =
      typeof m?.url === "string" ? m.url : undefined
    const fallbackUrl =
      m?.id && business
        ? `${API_BASE}/whatsapp/media/${encodeURIComponent(business)}/${encodeURIComponent(String(m.id))}`
        : undefined
    const mediaUrl = hostedUrl ?? fallbackUrl

    if (!text && !mediaUrl) {
      return { kind: "ignored", reason: `unsupported message type ${bodyType}` }
    }

    const quoted = body.context?.id ?? body.context?.message_id
    return {
      kind: "inbound",
      message: {
        phone: phone.replace(/\D/g, ""),
        message: text ?? "",
        caption: typeof m?.caption === "string" ? m.caption : undefined,
        messageId,
        timestamp: unixSeconds(body, data),
        senderName:
          typeof body.profile?.name === "string" ? body.profile.name : undefined,
        media:
          mediaKind && mediaUrl
            ? {
                id: String(m?.id ?? ""),
                kind: mediaKind,
                mime: String(m?.mime_type ?? "application/octet-stream"),
                filename: typeof m?.filename === "string" ? m.filename : undefined,
                url: mediaUrl,
                // Only Telnyx's own API endpoint needs the key; a hosted
                // file URL is pre-signed.
                bearerToken: hostedUrl ? undefined : process.env.TELNYX_API_KEY,
              }
            : undefined,
        referral: extractReferral(body.referral),
        quotedMessageId: typeof quoted === "string" ? quoted : undefined,
        provider: "telnyx",
      },
    }
  }

  // --- Status updates: learn the WhatsApp id of a message we sent ---
  // We store Telnyx's id when we send; a customer's reply quotes WhatsApp's.
  const telnyxId = typeof payload.id === "string" ? payload.id : ""
  const whatsappId = body.foreign_id ?? payload.foreign_id
  if (telnyxId && typeof whatsappId === "string" && whatsappId) {
    return { kind: "id_mapping", telnyxId, whatsappId }
  }

  return { kind: "ignored", reason: eventType || "unknown event" }
}
