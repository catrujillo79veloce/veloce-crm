// ---------------------------------------------------------------------------
// Which WhatsApp number a message to a customer must go out on.
//
// Customers reach us on two numbers: the shop's (305, via Telnyx with
// coexistence) and the old bot number (Meta's Cloud API). A number can only
// send free-form text inside ITS OWN 24-hour window with that customer. A
// message from the other number is accepted by the API and then silently
// never delivered (Meta's 131047 arrives later, in a status event we drop),
// so the CRM would show "sent" and the customer would get nothing.
//
// The rule, in one place:
//   - The customer's number is the one of their most recent inbound WhatsApp
//     message: channel_metadata.provider "telnyx" → Telnyx (305); anything
//     else → Meta (old number). Every contact with the same phone counts,
//     because simultaneous first messages have created duplicates.
//   - The 24-hour window is open while that message is under 24 hours old.
//   - A customer who never wrote on WhatsApp → Meta: it is the number with
//     approved templates, and what every send used before this rule.
//
// Operator alerts do NOT use this: they go to the operator, not a customer
// (lib/ai/operators.ts).
// ---------------------------------------------------------------------------

import type { WhatsAppProvider } from "@/lib/integrations/whatsapp"
import type { createAdminClient } from "@/lib/supabase/admin"
import { isWhatsAppUserId } from "@/lib/utils"
import { whatsappAddressVariants } from "@/lib/whatsapp/contact-address"

type AdminClient = ReturnType<typeof createAdminClient>

export const WINDOW_HOURS = 24

export interface WhatsAppRoute {
  /** Number to send on: "telnyx" = the shop's 305, "meta" = the old number. */
  provider: WhatsAppProvider
  /** True while that number may send this customer free-form messages. */
  windowOpen: boolean
}

/** A customer, as far as routing needs to know them. */
export interface RouteContact {
  id: string
  whatsapp_phone?: string | null
}

interface InboundRow {
  contact_id: string
  occurred_at: string
  channel_metadata?: unknown
}

/** Rows per read (PostgREST's cap) and ids per `in (...)` filter. */
const PAGE_SIZE = 1000
const IDS_PER_QUERY = 50
const LOOKUP_CONCURRENCY = 8

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Number a stored inbound message arrived on. */
export function providerOf(channelMetadata: unknown): WhatsAppProvider {
  if (channelMetadata && typeof channelMetadata === "object") {
    const provider = (channelMetadata as { provider?: unknown }).provider
    if (provider === "telnyx") return "telnyx"
  }
  return "meta"
}

/**
 * Digits of a phone, with Colombia's 57 added to a bare 10-digit mobile. A
 * customer who hides their number is keyed by their WhatsApp user id, as is
 * (see normalizePhone): its digits alone are no phone.
 */
export function phoneKey(phone: string | null | undefined): string {
  if (isWhatsAppUserId(String(phone ?? ""))) return String(phone).trim()
  const digits = String(phone ?? "").replace(/\D/g, "")
  return digits.length === 10 && digits.startsWith("3") ? `57${digits}` : digits
}

/**
 * The ways one phone can be stored in crm_contacts.whatsapp_phone. Contacts
 * from the webhooks are "+57…"; a few older or manual ones are bare digits,
 * with or without the 57.
 */
export function phoneVariants(phone: string | null | undefined): string[] {
  // A WhatsApp user id: itself, and the digits-only form it was once stored in.
  if (isWhatsAppUserId(String(phone ?? ""))) return whatsappAddressVariants(String(phone))
  const digits = String(phone ?? "").replace(/\D/g, "")
  if (!digits) return []
  const key = phoneKey(digits)
  const local = key.length === 12 && key.startsWith("573") ? key.slice(2) : null
  return Array.from(new Set([key, `+${key}`, digits, ...(local ? [local] : [])]))
}

/** The route given the customer's newest inbound WhatsApp message (if any). */
export function routeFromNewest(
  newest: { occurred_at: string; channel_metadata?: unknown } | null | undefined,
  now: Date
): WhatsAppRoute {
  if (!newest) return { provider: "meta", windowOpen: false }
  const ageMs = now.getTime() - new Date(newest.occurred_at).getTime()
  return {
    provider: providerOf(newest.channel_metadata),
    windowOpen: Number.isFinite(ageMs) && ageMs < WINDOW_HOURS * 3_600_000,
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

// ---------------------------------------------------------------------------
// Database lookups
// ---------------------------------------------------------------------------

/**
 * Group contacts by phone, adding every other contact with the same phone.
 * Returns contact id → group key (the phone, or the id when there is none).
 * Throws when the database cannot be read.
 */
export async function samePhoneGroups(
  supabase: AdminClient,
  contacts: RouteContact[]
): Promise<Map<string, string>> {
  const groupOf = new Map<string, string>()
  const phones = new Set<string>()
  for (const c of contacts) {
    const key = phoneKey(c.whatsapp_phone)
    groupOf.set(c.id, key || `id:${c.id}`)
    if (key) phones.add(key)
  }

  for (const batch of chunk(Array.from(phones), IDS_PER_QUERY)) {
    const variants = batch.flatMap((p) => phoneVariants(p))
    const { data, error } = await supabase
      .from("crm_contacts")
      .select("id, whatsapp_phone")
      .in("whatsapp_phone", variants)
    if (error) throw new Error(`Contact lookup failed: ${error.message}`)
    for (const row of (data ?? []) as RouteContact[]) {
      const key = phoneKey(row.whatsapp_phone)
      if (key && phones.has(key) && !groupOf.has(row.id)) groupOf.set(row.id, key)
    }
  }
  return groupOf
}

function idsByGroup(groupOf: Map<string, string>): Map<string, string[]> {
  const out = new Map<string, string[]>()
  groupOf.forEach((key, id) => {
    const ids = out.get(key) ?? []
    ids.push(id)
    out.set(key, ids)
  })
  return out
}

/** Newest inbound WhatsApp message among these contacts. */
async function newestInbound(
  supabase: AdminClient,
  contactIds: string[]
): Promise<InboundRow | undefined> {
  const { data, error } = await supabase
    .from("crm_interactions")
    .select("contact_id, occurred_at, channel_metadata")
    .in("contact_id", contactIds)
    .eq("type", "whatsapp_message")
    .eq("direction", "inbound")
    .order("occurred_at", { ascending: false })
    .limit(1)
  if (error) throw new Error(`Inbound lookup failed: ${error.message}`)
  return ((data ?? []) as InboundRow[])[0]
}

/**
 * This contact and every other contact with the same phone (this one first).
 * A customer can exist twice when two of their first messages arrive at the
 * same moment; whatever is decided for one copy holds for all of them.
 */
export async function samePhoneContactIds(
  supabase: AdminClient,
  contact: RouteContact
): Promise<string[]> {
  return Array.from((await samePhoneGroups(supabase, [contact])).keys())
}

/** Route for a customer already known as these contact ids (same phone). */
export async function routeForContactIds(
  supabase: AdminClient,
  contactIds: string[],
  now: Date = new Date()
): Promise<WhatsAppRoute> {
  return routeFromNewest(await newestInbound(supabase, contactIds), now)
}

/**
 * Route for one customer. Throws when the database cannot be read: a guess
 * would either send from the wrong number or refuse a customer for nothing.
 */
export async function resolveWhatsAppRoute(
  supabase: AdminClient,
  contact: RouteContact,
  now: Date = new Date()
): Promise<WhatsAppRoute> {
  return routeForContactIds(supabase, await samePhoneContactIds(supabase, contact), now)
}

/**
 * Routes for many customers (contact id → route). One newest-message lookup
 * per phone, a few at a time.
 */
export async function resolveWhatsAppRoutes(
  supabase: AdminClient,
  contacts: RouteContact[],
  now: Date = new Date()
): Promise<Map<string, WhatsAppRoute>> {
  const groupOf = await samePhoneGroups(supabase, contacts)
  const groups = Array.from(idsByGroup(groupOf).entries())

  const routeOfGroup = new Map<string, WhatsAppRoute>()
  for (let i = 0; i < groups.length; i += LOOKUP_CONCURRENCY) {
    await Promise.all(
      groups.slice(i, i + LOOKUP_CONCURRENCY).map(async ([key, ids]) => {
        routeOfGroup.set(key, routeFromNewest(await newestInbound(supabase, ids), now))
      })
    )
  }

  const out = new Map<string, WhatsAppRoute>()
  for (const c of contacts) {
    const route = routeOfGroup.get(groupOf.get(c.id) ?? "")
    if (route) out.set(c.id, route)
  }
  return out
}

/**
 * Only the customers whose window is open now (contact id → route), for
 * free-form broadcasts. Cheaper than resolveWhatsAppRoutes: one read of the
 * last 24 hours of inbound WhatsApp messages per IDS_PER_QUERY contacts.
 */
export async function openWindowRoutes(
  supabase: AdminClient,
  contacts: RouteContact[],
  now: Date = new Date(),
  options: { pageSize?: number } = {}
): Promise<Map<string, WhatsAppRoute>> {
  const pageSize = options.pageSize ?? PAGE_SIZE
  const groupOf = await samePhoneGroups(supabase, contacts)
  const idsOf = idsByGroup(groupOf)
  const since = new Date(now.getTime() - WINDOW_HOURS * 3_600_000).toISOString()

  // Newest inbound message of the last 24 hours, per phone.
  const newestOfGroup = new Map<string, InboundRow>()
  const keep = (key: string, row: InboundRow) => {
    const current = newestOfGroup.get(key)
    if (!current || new Date(row.occurred_at) > new Date(current.occurred_at)) {
      newestOfGroup.set(key, row)
    }
  }

  for (const ids of chunk(Array.from(groupOf.keys()), IDS_PER_QUERY)) {
    const { data, error } = await supabase
      .from("crm_interactions")
      .select("contact_id, occurred_at, channel_metadata")
      .in("contact_id", ids)
      .eq("type", "whatsapp_message")
      .eq("direction", "inbound")
      .gte("occurred_at", since)
      .order("occurred_at", { ascending: false })
      .limit(pageSize)
    if (error) throw new Error(`Inbound lookup failed: ${error.message}`)
    const rows = (data ?? []) as InboundRow[]
    for (const row of rows) {
      const key = groupOf.get(row.contact_id)
      if (key) keep(key, row)
    }

    // A full page may have cut off the quieter customers of this batch (the
    // rows are newest first): look those up one by one.
    if (rows.length >= pageSize) {
      const missing = Array.from(new Set(ids.map((id) => groupOf.get(id) ?? "")))
        .filter((key) => key && !newestOfGroup.has(key))
      for (const key of missing) {
        const row = await newestInbound(supabase, idsOf.get(key) ?? [])
        if (row) keep(key, row)
      }
    }
  }

  // The newest message of the last 24 hours is the newest message, full stop:
  // its number is the customer's number, and its window is the one open.
  const out = new Map<string, WhatsAppRoute>()
  for (const c of contacts) {
    const route = routeFromNewest(newestOfGroup.get(groupOf.get(c.id) ?? ""), now)
    if (route.windowOpen) out.set(c.id, route)
  }
  return out
}
