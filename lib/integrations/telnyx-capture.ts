// ---------------------------------------------------------------------------
// TEMPORARY — capture where Telnyx puts the sender's identity.
//
// Two things are unknown and must not be guessed (the original parser was
// written from the docs and got them wrong):
//   1. Some customers arrive with a 16-digit "phone" that is no phone
//      (probably WhatsApp's business-scoped id for users who hide their
//      number). Where does Telnyx put it, and in what form?
//   2. The customer's profile name never arrives. Does Telnyx send it at all,
//      and under which key?
//
// So for a few webhooks we store, on the message's own CRM row
// (channel_metadata.telnyx_capture), the list of keys in the payload and the
// values of identity fields only. Never the customer's text or files:
// whatever sits under the message content (text, media, caption, buttons,
// shared contacts, location…) contributes key names, never values.
//
// Remove this file and its call in app/api/webhooks/telnyx/route.ts once the
// parser is fixed.
// ---------------------------------------------------------------------------

import type { createAdminClient } from "@/lib/supabase/admin"

type AdminClient = ReturnType<typeof createAdminClient>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

export type CaptureReason = "invalid_from" | "invalid_echo_to" | "sample"

export interface TelnyxCapture {
  reason: CaptureReason
  event: string
  /** Every key path in the webhook (arrays as [0]); names only, no values. */
  keys: string[]
  /** Values of identity-like fields, outside the message content. */
  identity: Record<string, string>
}

/** How many captures of each kind to keep. */
export const CAPTURE_LIMITS: Record<CaptureReason, number> = {
  invalid_from: 20,
  invalid_echo_to: 10,
  sample: 5,
}

/** A phone in E.164 (optional "+", up to 15 digits) and nothing else. */
export function isE164(raw: string): boolean {
  return /^\+?[1-9]\d{6,14}$/.test(raw.trim())
}

/** Subtrees that hold what the customer (or the shop) wrote or sent. */
const CONTENT_KEYS = new Set([
  "text",
  "image",
  "audio",
  "video",
  "document",
  "sticker",
  "location",
  "contacts",
  "interactive",
  "button",
  "reaction",
  "order",
  "caption",
  "referral",
  "context",
  "media",
  "errors",
])

/** Identity-like key names whose string values are kept. */
const IDENTITY_KEY =
  /^(from|to|phone_number|wa_id|from_user_id|user_id|recipient_user_id|parent_user_id|username|name|formatted_name|first_name|last_name|display_name|profile_name|pushname|push_name|sender_name)$/i

const MAX_DEPTH = 6
const MAX_VALUE = 80

function walk(
  node: unknown,
  path: string,
  depth: number,
  inContent: boolean,
  isContent: (key: string) => boolean,
  out: TelnyxCapture
): void {
  if (depth > MAX_DEPTH || node === null || typeof node !== "object") return
  if (Array.isArray(node)) {
    if (node.length > 0) {
      walk(node[0], `${path}[0]`, depth + 1, inContent, isContent, out)
    }
    return
  }
  for (const [key, value] of Object.entries(node as Json)) {
    const childPath = path ? `${path}.${key}` : key
    if (!out.keys.includes(childPath)) out.keys.push(childPath)
    const childInContent = inContent || isContent(key)
    if (!childInContent && IDENTITY_KEY.test(key)) {
      if (typeof value === "string" || typeof value === "number") {
        out.identity[childPath] = String(value).slice(0, MAX_VALUE)
      }
    }
    walk(value, childPath, depth + 1, childInContent, isContent, out)
  }
}

function phoneOf(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) return phoneOf(value[0])
  if (value && typeof value === "object") {
    return String((value as Json).phone_number ?? "")
  }
  return ""
}

/**
 * What to capture from a webhook, or null. A message from an address that is
 * not a valid phone is always worth it; a normal message only as a sample
 * (the caller limits how many).
 */
export function buildTelnyxCapture(webhook: Json): TelnyxCapture | null {
  const data: Json = webhook?.data ?? {}
  const payload: Json = data.payload ?? {}
  const body: Json = payload.body ?? {}
  const event = String(data.event_type ?? "")
  if (String(payload.type ?? "").toUpperCase() !== "WHATSAPP") return null

  let reason: CaptureReason
  if (event === "message.received") {
    // Same lookup the parser does today.
    const from = phoneOf(payload.from) || String(body.from ?? "")
    reason = isE164(from) ? "sample" : "invalid_from"
  } else if (event === "message.echo") {
    if (isE164(phoneOf(payload.to))) return null
    reason = "invalid_echo_to"
  } else {
    return null
  }

  // "contacts" is content only when the customer shared contact cards; in
  // any other message it may be WhatsApp's description of the sender.
  const sharedContacts = String(body.type ?? "") === "contacts"
  const isContent = (key: string) =>
    key === "contacts" ? sharedContacts : CONTENT_KEYS.has(key)

  const out: TelnyxCapture = { reason, event, keys: [], identity: {} }
  walk(webhook, "", 0, false, isContent, out)
  return out
}

/** Reasons already at their limit in this instance: skip the count query. */
const full = new Set<CaptureReason>()

/**
 * Attach the capture to the CRM row the pipeline saved for this message.
 * Best effort: any failure is only logged.
 */
export async function storeTelnyxCapture(
  supabase: AdminClient,
  channelMessageId: string,
  capture: TelnyxCapture
): Promise<void> {
  if (full.has(capture.reason)) return
  try {
    const { count, error } = await supabase
      .from("crm_interactions")
      .select("id", { count: "exact", head: true })
      .eq("channel_metadata->telnyx_capture->>reason", capture.reason)
    if (error) throw error
    if ((count ?? 0) >= CAPTURE_LIMITS[capture.reason]) {
      full.add(capture.reason)
      return
    }

    const { data: row } = await supabase
      .from("crm_interactions")
      .select("id, channel_metadata")
      .eq("channel_message_id", channelMessageId)
      .limit(1)
      .maybeSingle()
    if (!row) return

    const metadata = (row.channel_metadata ?? {}) as Json
    await supabase
      .from("crm_interactions")
      .update({ channel_metadata: { ...metadata, telnyx_capture: capture } })
      .eq("id", row.id)
    console.log("[Telnyx] Captured payload shape:", capture.reason)
  } catch (e) {
    console.error("[Telnyx] Capture failed:", e)
  }
}
