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
// NOTE: written from Telnyx's documentation, before an account existed, and
// checked against real webhooks in December 2026 for who wrote (phone, or
// WhatsApp user id for customers who hide their number). Telnyx's
// message.received never carries the customer's profile name.
// ---------------------------------------------------------------------------

import crypto from "node:crypto"
import { isWhatsAppUserId } from "@/lib/utils"
import type {
  MessageReferral,
  ParsedWhatsAppMessage,
  SendResult,
  WhatsAppMediaKind,
} from "@/lib/integrations/whatsapp"
import { PHONE_MEDIA_KINDS, phoneMediaPlaceholder } from "@/lib/whatsapp/phone-media"

const API_BASE = "https://api.telnyx.com/v2"
const SIGNATURE_TOLERANCE_SECONDS = 5 * 60
/** DER prefix that turns a raw 32-byte Ed25519 key into an SPKI public key. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")

/**
 * A WhatsApp address as Telnyx takes it: a phone in E.164, or the customer's
 * WhatsApp user id untouched (customers who hide their number).
 */
function toE164(address: string): string {
  if (isWhatsAppUserId(address)) return address.trim()
  const digits = address.replace(/\D/g, "")
  return digits ? `+${digits}` : ""
}

/** A phone in E.164 (optional "+", up to 15 digits) and nothing else. */
function isE164(raw: string): boolean {
  return /^\+?[1-9]\d{6,14}$/.test(raw.trim())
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
    return {
      ok: false,
      error: "Credenciales de Telnyx no configuradas",
      errorCode: "missing_credentials",
    }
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

export function parseTelnyxError(
  raw: string,
  status: number
): { error: string; errorCode?: number | string } {
  // Without a code in the body the HTTP status still says something (a 401
  // is a bad key), so it becomes the code: send-failures.ts reads it.
  const statusCode = `http_${status}`
  try {
    const first = JSON.parse(raw)?.errors?.[0]
    const code = first?.code ?? statusCode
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
  return { errorCode: statusCode, error: `HTTP ${status} desde Telnyx` }
}

// ---------------------------------------------------------------------------
// Health check (for /api/health)
// ---------------------------------------------------------------------------

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/**
 * Live check of what every reply on the 305 depends on: a working key,
 * money in the account and an enabled messaging profile. Reports status
 * only, never a secret.
 */
export async function checkTelnyxHealth(
  fetchImpl: FetchLike = fetch
): Promise<Record<string, string>> {
  const checks: Record<string, string> = {}
  const apiKey = process.env.TELNYX_API_KEY
  if (!apiKey) {
    checks["TELNYX_TEST"] = "FAIL: falta TELNYX_API_KEY"
    return checks
  }
  const headers = { Authorization: `Bearer ${apiKey}` }

  // Key + balance in one call: a bad key fails here, an empty account shows.
  try {
    const res = await fetchImpl(`${API_BASE}/balance`, { headers })
    const raw = await res.text()
    if (!res.ok) {
      const { errorCode, error } = parseTelnyxError(raw, res.status)
      checks["TELNYX_TEST"] = `FAIL: ${error}${errorCode ? ` (${errorCode})` : ""}`
    } else {
      const data = JSON.parse(raw)?.data ?? {}
      const available = Number(data.available_credit ?? data.balance)
      const currency = String(data.currency ?? "")
      checks["TELNYX_TEST"] = "OK"
      checks["TELNYX_BALANCE"] = !Number.isFinite(available)
        ? "FAIL: respuesta sin saldo"
        : available <= 0
          ? `FAIL: sin saldo (${available} ${currency})`.trim()
          : `OK (${available.toFixed(2)} ${currency})`.trim()
    }
  } catch (e: unknown) {
    checks["TELNYX_TEST"] = `FAIL: ${e instanceof Error ? e.message : String(e)}`
  }

  // Without the profile every send fails with 10004 (the 305 is not a
  // Telnyx number), so it must exist and be enabled.
  const profileId = process.env.TELNYX_MESSAGING_PROFILE_ID
  if (!profileId) {
    checks["TELNYX_PROFILE"] = "FAIL: falta TELNYX_MESSAGING_PROFILE_ID"
  } else {
    try {
      const res = await fetchImpl(
        `${API_BASE}/messaging_profiles/${encodeURIComponent(profileId)}`,
        { headers }
      )
      const raw = await res.text()
      if (!res.ok) {
        const { errorCode, error } = parseTelnyxError(raw, res.status)
        checks["TELNYX_PROFILE"] = `FAIL: ${error}${errorCode ? ` (${errorCode})` : ""}`
      } else {
        const enabled = JSON.parse(raw)?.data?.enabled
        checks["TELNYX_PROFILE"] =
          enabled === false ? "FAIL: perfil de mensajería desactivado" : "OK"
      }
    } catch (e: unknown) {
      checks["TELNYX_PROFILE"] = `FAIL: ${e instanceof Error ? e.message : String(e)}`
    }
  }

  return checks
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
  // `voice: true` on audio. Telnyx documents it as "true if voice message" and
  // sets it in its own sample; we used to leave it out, reasoning that Meta's
  // Cloud API has no such field and the voice-note bubble comes from the file
  // being Ogg/Opus. That reasoning assumed Telnyx only passes the object
  // through. The measurements say otherwise: audio NEVER arrives by this
  // number, whatever the codec (mp4 refused with 40008 in 6 s, four times;
  // Ogg/Opus accepted and then silent — no status webhook at all, never
  // delivered), while an image from the very same storage bucket does arrive.
  // So Telnyx treats audio differently somewhere, and this flag is the only
  // documented input we were not giving it. Every audio this app sends is a
  // voice note recorded in the inbox, so the flag is true for all of them.
  if (kind === "audio") media.voice = true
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
  /**
   * What kind of file it was, when it was one. Telnyx gives us no media URL
   * for an echo, so there is nothing to download or transcribe — but the kind
   * has to be saved, or the bot only ever sees the bracketed placeholder in
   * `text` and answers over whatever the asesor said in a voice note.
   */
  mediaKind?: WhatsAppMediaKind
  /** Stable id for de-duplication. */
  messageId: string
  occurredAt: string
}

export type TelnyxEvent =
  | { kind: "inbound"; message: ParsedWhatsAppMessage }
  | { kind: "echo"; echo: BusinessAppEcho }
  | { kind: "id_mapping"; telnyxId: string; whatsappId: string }
  /** Telnyx accepted one of our messages and then failed to deliver it. */
  | {
      kind: "send_failed"
      telnyxId: string
      /** Who it was for (phone or WhatsApp user id), to say which customer. */
      recipient: string
      status: string
      code: string
      title: string
      /** Telnyx's longer explanation ("" when it sends none). */
      detail: string
      /**
       * errors[0].meta, as sent. For 40008 (WhatsApp's catch-all) Telnyx
       * puts Meta's own error here: the real reason the message failed.
       */
      meta?: unknown
    }
  | { kind: "ignored"; reason: string }

/** One list, shared with the readers of what the phone sends. */
const MEDIA_KINDS: WhatsAppMediaKind[] = [...PHONE_MEDIA_KINDS]

/** Delivery statuses Telnyx reports for a message that did not arrive. */
const FAILED_STATUSES = ["sending_failed", "delivery_failed", "undeliverable"]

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

/**
 * Who wrote. Seen in real webhooks (December 2026): payload.from.phone_number
 * and body.from carry the phone in E.164; for a customer who hides their
 * number body.from is "" and both payload.from.phone_number and
 * body.from_user_id carry WhatsApp's user id ("CO.2433…"). The phone comes
 * back as digits (as Meta's webhook gives it), the user id as is: stripping
 * it to digits is what made it unanswerable.
 */
function senderAddress(payload: Json, body: Json): string {
  const candidates = [
    phoneOf(payload.from),
    String(body.from ?? ""),
    String(body.from_user_id ?? ""),
  ].map((c) => c.trim())
  for (const candidate of candidates) {
    const compact = candidate.replace(/[\s().-]/g, "")
    if (isE164(compact)) return compact.replace(/\D/g, "")
  }
  const userId = candidates.find(isWhatsAppUserId)
  // Anything else still gets saved (a lost message is worse); a send to it
  // fails loudly (Telnyx 40310 alert).
  return userId ?? candidates.find(Boolean) ?? ""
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
    // payload.to: the phone, or the user id of a customer who hides it.
    const to = (phoneOf(payload.to) || String(body.to_user_id ?? "")).trim()
    const messageId = String(payload.id ?? body.foreign_id ?? body.id ?? "")
    if (!to || !messageId) return { kind: "ignored", reason: "echo without ids" }
    const echoMediaKind = MEDIA_KINDS.find((k) => body[k])
    // The caption first: WhatsApp puts what the asesor typed with a photo in
    // `image.caption`, not in `text.body` (the inbound branch below reads it
    // the same way). Dropping it was the worse half of this bug — the bot was
    // told "a file went out and you have no idea what it says" when the price
    // was right there in the webhook.
    const echoCaption = echoMediaKind
      ? (body[echoMediaKind] as { caption?: unknown } | undefined)?.caption
      : undefined
    // A type that is not a file (a location, a contact card, a reaction) has no
    // key of its own, so only `body.type` names it. Without this such an echo
    // was saved with an empty body and vanished from the thread: the bot never
    // knew anything had left the shop, and the owed-replies cron answered over
    // it. Four of them in the first five days.
    const echoType = String(body.type ?? "")
    const text =
      body.text?.body ??
      (typeof echoCaption === "string" && echoCaption.trim()
        ? echoCaption
        : echoMediaKind || (echoType && echoType.toLowerCase() !== "text")
          ? phoneMediaPlaceholder(echoType)
          : "")
    return {
      kind: "echo",
      echo: {
        to,
        text: String(text),
        ...(echoMediaKind ? { mediaKind: echoMediaKind } : {}),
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

    const phone = senderAddress(payload, body)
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
        phone,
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

  const telnyxId = typeof payload.id === "string" ? payload.id : ""

  // --- Status updates: a message we sent failed after being accepted ---
  // The send call already returned "ok", so this is the only place the
  // failure shows up.
  const firstError: Json | undefined = Array.isArray(payload.errors)
    ? payload.errors[0]
    : undefined
  const recipientStatus = String(
    (Array.isArray(payload.to) ? payload.to[0]?.status : undefined) ?? ""
  )
  if (
    eventType.startsWith("message.") &&
    (firstError || FAILED_STATUSES.includes(recipientStatus))
  ) {
    return {
      kind: "send_failed",
      telnyxId,
      recipient: phoneOf(payload.to),
      status: recipientStatus,
      code: String(firstError?.code ?? ""),
      title: String(firstError?.title ?? firstError?.detail ?? ""),
      // Kept apart from the title: it used to be dropped whenever a title
      // came along, and with it Meta's error behind a 40008.
      detail: String(firstError?.detail ?? ""),
      ...(firstError?.meta != null ? { meta: firstError.meta } : {}),
    }
  }

  // --- Status updates: learn the WhatsApp id of a message we sent ---
  // We store Telnyx's id when we send; a customer's reply quotes WhatsApp's.
  const whatsappId = body.foreign_id ?? payload.foreign_id
  if (telnyxId && typeof whatsappId === "string" && whatsappId) {
    return { kind: "id_mapping", telnyxId, whatsappId }
  }

  return { kind: "ignored", reason: eventType || "unknown event" }
}
