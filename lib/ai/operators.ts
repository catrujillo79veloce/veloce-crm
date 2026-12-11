// Who receives operator alerts on WhatsApp.
//
// The primary number comes from ADMIN_ALERT_PHONE (comma-separated list
// allowed). More numbers — e.g. the shop's phone — live in the database
// (crm_app_settings.admin_alert_phones, an array of strings) so they can be
// changed without a deploy and stay out of this public repository.
//
// Every alert goes to all of them; a reply to the alert from any of them is
// forwarded to the customer.

import { sendWhatsAppMessage } from "@/lib/integrations/whatsapp"
import { createAdminClient } from "@/lib/supabase/admin"

const CACHE_MS = 60_000
let cache: { at: number; phones: string[] } | null = null

export function normalizePhone(phone: string): string {
  return phone.replace(/\D/g, "")
}

function envPhones(): string[] {
  return (process.env.ADMIN_ALERT_PHONE ?? "573176354893")
    .split(",")
    .map(normalizePhone)
    .filter((p) => p.length >= 8)
}

/** Merge and de-duplicate, keeping order (primary number first). */
export function mergePhones(...lists: unknown[][]): string[] {
  const out: string[] = []
  for (const list of lists) {
    for (const raw of list) {
      if (typeof raw !== "string") continue
      const p = normalizePhone(raw)
      if (p.length >= 8 && !out.includes(p)) out.push(p)
    }
  }
  return out
}

export async function getOperatorPhones(): Promise<string[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.phones
  let extra: unknown[] = []
  try {
    const { data } = await createAdminClient()
      .from("crm_app_settings")
      .select("value")
      .eq("key", "admin_alert_phones")
      .maybeSingle()
    if (Array.isArray(data?.value)) extra = data.value
  } catch (e) {
    console.error("[Operators] Could not read admin_alert_phones:", e)
  }
  // Never alert the number the bot itself sends from (after the single-number
  // switch the shop phone IS the bot): WhatsApp cannot message itself.
  const own = normalizePhone(
    process.env.WHATSAPP_PROVIDER === "telnyx"
      ? process.env.TELNYX_WHATSAPP_NUMBER ?? ""
      : ""
  )
  const ownNumbers = await getOwnPhones()
  const phones = mergePhones(envPhones(), extra).filter(
    (p) => p !== own && !ownNumbers.includes(p)
  )
  cache = { at: Date.now(), phones }
  return phones
}

// ---------------------------------------------------------------------------
// Veloce's own WhatsApp numbers (the shop number on Telnyx, the bot number on
// Meta's Cloud API, ...). A message *from* one of them is never a customer:
// typically it is one of our own alerts landing on the shop phone. Answering
// it would start a loop between our own numbers. Listed in
// crm_app_settings.own_whatsapp_numbers (kept out of this public repository)
// plus TELNYX_WHATSAPP_NUMBER.
// ---------------------------------------------------------------------------

let ownCache: { at: number; phones: string[] } | null = null

export async function getOwnPhones(): Promise<string[]> {
  if (ownCache && Date.now() - ownCache.at < CACHE_MS) return ownCache.phones
  let listed: unknown[] = []
  try {
    const { data } = await createAdminClient()
      .from("crm_app_settings")
      .select("value")
      .eq("key", "own_whatsapp_numbers")
      .maybeSingle()
    if (Array.isArray(data?.value)) listed = data.value
  } catch (e) {
    console.error("[Operators] Could not read own_whatsapp_numbers:", e)
  }
  const phones = mergePhones([process.env.TELNYX_WHATSAPP_NUMBER ?? ""], listed)
  ownCache = { at: Date.now(), phones }
  return phones
}

export async function isOwnPhone(phone: string): Promise<boolean> {
  const p = normalizePhone(phone)
  return p.length >= 8 && (await getOwnPhones()).includes(p)
}

export async function isOperatorPhone(phone: string): Promise<boolean> {
  const p = normalizePhone(phone)
  return (await getOperatorPhones()).includes(p)
}

/**
 * Send one alert to every operator number. ok = it reached at least one.
 * messageIds are recorded so a swipe-reply from any phone is forwarded.
 */
export async function sendToOperators(
  text: string
): Promise<{ ok: boolean; messageIds: string[]; error?: string }> {
  const phones = await getOperatorPhones()
  const results = await Promise.allSettled(
    phones.map((p) => sendWhatsAppMessage(p, text))
  )
  const messageIds: string[] = []
  const errors: string[] = []
  results.forEach((r, i) => {
    if (r.status === "fulfilled" && r.value.ok) {
      if (r.value.messageId) messageIds.push(r.value.messageId)
    } else {
      const why = r.status === "rejected" ? String(r.reason) : r.value.error
      errors.push(`${phones[i].slice(-4)}: ${why}`)
    }
  })
  if (errors.length) console.error("[Operators] Some alerts failed:", errors.join(" | "))
  const ok = results.some((r) => r.status === "fulfilled" && r.value.ok)
  return { ok, messageIds, error: ok ? undefined : errors.join(" | ") }
}
