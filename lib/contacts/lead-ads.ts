// ---------------------------------------------------------------------------
// Saving a Facebook Lead Ads submission: its contact, its interaction and its
// lead, exactly once per lead.
//
// Meta can deliver the same lead twice at the same moment (a slow answer, a
// double subscription): both runs pass the webhook's "already seen" check.
// The lead's id is the interaction's channel_message_id, which is unique, so
// the interaction is saved first: the run that saves it creates the lead, the
// other one (23505) stops there. Two deliveries, one lead.
//
// A person who is already in the CRM (same phone, or same email without a
// phone) gets the lead on their contact. Lead Ads is not public (Meta sends
// it from the person's own account), so it may fill what the contact lacks:
// an empty email and a made-up name. Everything the form brought is kept on
// the interaction too, so nothing is lost when the contact already had it.
//
// A merge of duplicate contacts can delete the contact while this runs: the
// interaction and the lead then go to the contact that kept its history
// (crm_contact_merged_into). A lead the database still refuses comes back
// as "lost", like a contact that could not be saved, so an alert goes out.
// ---------------------------------------------------------------------------

import type { createAdminClient } from "@/lib/supabase/admin"
import type { FacebookLeadData, ParsedLeadgenEvent } from "@/lib/integrations/facebook"
import { describeDbError, type DbError } from "@/lib/contacts/identity"
import {
  assignContactIfUnassigned,
  findLeadContact,
  findOrCreateLeadContact,
  saveInboundInteraction,
} from "@/lib/contacts/ingest"
import { mergedInto } from "@/lib/contacts/merged-into"
import { normalizePhone } from "@/lib/utils"

type AdminClient = ReturnType<typeof createAdminClient>

export type LeadAdResult =
  /** Saved: `existing` when the person was already a contact. */
  | { status: "saved"; contactId: string; existing: boolean }
  /** Another delivery of this lead got there first: nothing done. */
  | { status: "duplicate" }
  /**
   * The contact or the lead could not be saved: the lead is lost unless
   * someone acts (the webhook sends the alert).
   */
  | { status: "lost"; error: DbError | null }

export async function saveLeadAdSubmission(
  supabase: AdminClient,
  opts: {
    event: ParsedLeadgenEvent
    lead: FacebookLeadData
    /** The team member who gets the lead (round-robin), or null. */
    pickMember: () => Promise<string | null>
  }
): Promise<LeadAdResult> {
  const { event, lead } = opts
  const email = lead.email ? lead.email.toLowerCase().trim() : null
  const phone = lead.phone ? normalizePhone(lead.phone) : null
  const firstName = lead.first_name.trim()
  const lastName = lead.last_name.trim()

  // NOTE: Lead Ads payload does NOT include the user's Messenger PSID,
  // so we cannot set facebook_id here. Setting pageId would corrupt
  // Messenger lookups (every lead would share the page's id).
  const contactInsert: Record<string, unknown> = {
    // No made-up surname: "Facebook" alone is recognized as a placeholder
    // (crm_is_placeholder_name), so a merge keeps the copy's real name.
    first_name: firstName || "Facebook",
    last_name: lastName,
    source: "facebook_lead_ads",
    source_detail: `form:${event.formId}`,
    city: lead.city || "Medellin",
    status: "active",
    interests: [],
    ...(email ? { email } : {}),
    ...(phone ? { phone, whatsapp_phone: phone } : {}),
  }

  // Someone who already wrote on WhatsApp (or sent a form before) is the
  // same contact: it gets the new lead, and only what it lacks is filled.
  const resolved = await findOrCreateLeadContact(supabase, {
    phone,
    email,
    insert: contactInsert,
    label: "Facebook",
    fillEmptyEmail: true,
    realName: firstName ? { first_name: firstName, last_name: lastName } : null,
  })
  if (!resolved.ok) return { status: "lost", error: resolved.error }

  // What the person sent, whole: on an existing contact the form's email,
  // phone, city or name may differ from the contact's and would otherwise
  // be dropped.
  const submitted = {
    name: lead.name || null,
    email,
    phone,
    city: lead.city,
  }

  // Claim the lead (see above): only the run that saves this interaction
  // goes on to create the lead.
  const claim = await saveInboundInteraction(
    supabase,
    {
      contact_id: resolved.id,
      type: "website_form",
      direction: "inbound",
      subject: "Facebook Lead Ad Submission",
      body: JSON.stringify({
        source: "facebook_lead_ads",
        form_id: event.formId,
        submitted,
        lead_data: lead.custom_fields,
      }),
      channel_message_id: event.leadgenId,
      channel_metadata: {
        platform: "facebook",
        page_id: event.pageId,
        form_id: event.formId,
        leadgen_id: event.leadgenId,
        submitted,
      },
      occurred_at: event.createdTime
        ? new Date(event.createdTime * 1000).toISOString()
        : new Date().toISOString(),
    },
    {
      label: "Facebook",
      // Merged away since it was found: the contact that kept its history
      // (the form's email may not be the one that contact kept), else
      // whoever has the form's phone or email now.
      refindContact: async () =>
        (await mergedInto(supabase, resolved.id)) ??
        (await findLeadContact(supabase, { phone, email }))?.id ??
        null,
    }
  )
  if (claim.status === "duplicate") return { status: "duplicate" }
  if (claim.status === "lost") {
    // The lead matters more than its log line: create it anyway.
    console.error("[Facebook] Interaction creation failed:", describeDbError(claim.error))
  }
  // A merge can delete the contact before the lead is saved too (or already
  // did, when the interaction was lost): the lead goes to the contact that
  // kept its history.
  const claimed = claim.status === "saved" ? claim.contactId : resolved.id
  const contactId = (await mergedInto(supabase, claimed)) ?? claimed

  const assignedTo = await opts.pickMember()

  const { data: maxPosData } = await supabase
    .from("crm_leads")
    .select("position")
    .eq("status", "new")
    .order("position", { ascending: false })
    .limit(1)
  const nextPosition =
    maxPosData && maxPosData.length > 0 ? (maxPosData[0] as { position: number }).position + 1 : 0

  const { error: leadError } = await supabase.from("crm_leads").insert({
    contact_id: contactId,
    title: `Facebook Lead - ${lead.name || lead.email || "Sin nombre"}`,
    status: "new",
    priority: "medium",
    source: "facebook_lead_ads",
    source_detail: `form:${event.formId}`,
    assigned_to: assignedTo,
    position: nextPosition,
    score: 0,
  })
  if (leadError) {
    // No lead, no follow-up: reported like a lost contact, so the alert
    // tells someone to find it in Meta.
    console.error("[Facebook] Lead creation failed:", describeDbError(leadError))
    return { status: "lost", error: leadError }
  }

  // A returning customer keeps the person they already have.
  await assignContactIfUnassigned(supabase, contactId, assignedTo)

  return { status: "saved", contactId, existing: resolved.existing !== null }
}
