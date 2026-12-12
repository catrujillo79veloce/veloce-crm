// ---------------------------------------------------------------------------
// Marketing audience resolver.
//
// Turns a saved audience filter into a list of contact IDs that have a
// WhatsApp number. campaignSendDecision then says, per customer, whether the
// campaign goes out and from which number (lib/whatsapp/customer-route.ts).
// ---------------------------------------------------------------------------

import type { WhatsAppProvider } from "@/lib/integrations/whatsapp"
import type { createAdminClient } from "@/lib/supabase/admin"
import type { WhatsAppRoute } from "@/lib/whatsapp/customer-route"

type AdminClient = ReturnType<typeof createAdminClient>

export interface AudienceFilter {
  tags?: string[] // tag names (any-of)
  source?: string // crm_contact_source
  city?: string
  /** Pre-computed contact IDs (used by lifecycle automations & saved lists). */
  contact_ids?: string[]
  /** Marker so we can show an "Automático" badge in the UI. Resolver ignores. */
  lifecycle_rule?: "winback_90d" | "overhaul_1y" | "birthday"
}

export interface AudienceContact {
  id: string
  first_name: string
  whatsapp_phone: string
}

export async function resolveAudience(
  supabase: AdminClient,
  filter: AudienceFilter
): Promise<AudienceContact[]> {
  // Short-circuit for pre-computed audiences (lifecycle / saved lists).
  if (filter.contact_ids && filter.contact_ids.length > 0) {
    const { data } = await supabase
      .from("crm_contacts")
      .select("id, first_name, whatsapp_phone")
      .in("id", filter.contact_ids)
      .not("whatsapp_phone", "is", null)
      .neq("whatsapp_phone", "")
      .limit(2000)
    return (data ?? []).filter((c) => c.whatsapp_phone) as AudienceContact[]
  }

  // If tags are specified, start from contacts carrying any of those tags.
  let contactIdFilter: string[] | null = null
  if (filter.tags && filter.tags.length > 0) {
    const { data: tags } = await supabase
      .from("crm_tags")
      .select("id")
      .in("name", filter.tags)
    const tagIds = (tags ?? []).map((t) => t.id)
    if (tagIds.length === 0) return []
    const { data: tagged } = await supabase
      .from("crm_contact_tags")
      .select("contact_id")
      .in("tag_id", tagIds)
    contactIdFilter = Array.from(
      new Set((tagged ?? []).map((r) => r.contact_id as string))
    )
    if (contactIdFilter.length === 0) return []
  }

  let query = supabase
    .from("crm_contacts")
    .select("id, first_name, whatsapp_phone")
    .not("whatsapp_phone", "is", null)
    .neq("whatsapp_phone", "")

  if (filter.source) query = query.eq("source", filter.source)
  if (filter.city) query = query.ilike("city", `%${filter.city}%`)
  if (contactIdFilter) query = query.in("id", contactIdFilter)

  const { data } = await query.limit(2000)
  return (data ?? []).filter((c) => c.whatsapp_phone) as AudienceContact[]
}

export type CampaignMode = "freeform" | "template"

export type CampaignSendDecision =
  | { send: true; provider: WhatsAppProvider }
  | {
      send: false
      /**
       * window_closed — free text: the customer's number may not write them now.
       * shop_number   — template: the customer talks to the 305, and templates
       *                 exist only on the old number (none set up via Telnyx).
       */
      reason: "window_closed" | "shop_number"
    }

/**
 * Whether one customer gets the campaign, and from which number.
 *
 * A campaign goes out on the number the customer talks to. Free text needs
 * that number's 24-hour window open. Templates only exist on the old number
 * (Meta), so a customer of the 305 is left out rather than sent a template
 * from a number the shop does not watch.
 */
export function campaignSendDecision(
  mode: CampaignMode,
  route: WhatsAppRoute | undefined
): CampaignSendDecision {
  if (mode === "freeform") {
    return route?.windowOpen
      ? { send: true, provider: route.provider }
      : { send: false, reason: "window_closed" }
  }
  // Never wrote on WhatsApp, or wrote to the old number: Meta's template.
  if (route?.provider === "telnyx") return { send: false, reason: "shop_number" }
  return { send: true, provider: "meta" }
}
