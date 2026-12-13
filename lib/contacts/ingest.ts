// ---------------------------------------------------------------------------
// Finding or creating the contact an inbound message (or form) belongs to,
// and saving the message on it, when the same customer can arrive twice at
// the same moment.
//
// crm_contacts keeps each WhatsApp address, Instagram id and Facebook id
// unique (lib/contacts/identity). Two runs for one new customer (a burst of
// WhatsApp messages, Meta delivering an Instagram event twice, a double
// click on the web form) both look the customer up, find nothing and insert:
// the second insert fails with 23505. That run reads the contact again and
// carries on with the one that won. Before, a failed insert was a quiet
// `continue`: the webhook answered 200, nobody retried and the customer's
// message was gone without a trace.
//
// A merge (crm_merge_contacts) can also delete the contact a run already
// found, before the message (or the bot's reply to it) is saved on it: that
// insert fails with 23503, and the message goes to the contact that took
// over the identifier.
// ---------------------------------------------------------------------------

import type { createAdminClient } from "@/lib/supabase/admin"
import type { MessageReferral } from "@/lib/integrations/whatsapp"
import {
  describeDbError,
  isForeignKeyViolation,
  isPlaceholderName,
  isUniqueViolation,
  violatedConstraint,
  type DbError,
} from "@/lib/contacts/identity"
import { mergedInto } from "@/lib/contacts/merged-into"
import {
  findWhatsAppContact,
  findWhatsAppContactByKey,
  newWhatsAppContact,
  whatsappAddressVariants,
} from "@/lib/whatsapp/contact-address"

type AdminClient = ReturnType<typeof createAdminClient>
type Row = Record<string, unknown>

export type ContactResolution<T> =
  /**
   * `existing`: the contact was already there (found, or found again after
   * losing a race: `raced`), null when this run created it.
   */
  | { ok: true; id: string; existing: T | null; raced: boolean }
  | { ok: false; error: DbError | null }

/**
 * Find the contact, or create it. When the insert collides with a contact
 * created a moment ago by another run (23505), that contact is looked up
 * again and used. Any other failure, or a collision whose winner cannot be
 * found, comes back as `ok: false` for the caller to report: the message it
 * carries has nowhere to be saved.
 */
export async function findOrCreateContact<T extends { id: string }>(opts: {
  find: () => Promise<T | null>
  create: () => PromiseLike<{ data: { id: string } | null; error: DbError | null }>
  /**
   * The lookup after a collision, when it can search wider than `find`
   * (e.g. a phone stored in a form `find` does not try). Default: `find`.
   */
  refind?: () => Promise<T | null>
  /** Log prefix: "WhatsApp", "Instagram"… */
  label: string
}): Promise<ContactResolution<T>> {
  const found = await opts.find()
  if (found) return { ok: true, id: found.id, existing: found, raced: false }

  const { data, error } = await opts.create()
  if (!error && data) return { ok: true, id: data.id, existing: null, raced: false }

  if (isUniqueViolation(error)) {
    const winner = await (opts.refind ?? opts.find)()
    if (winner) {
      console.log(`[${opts.label}] Contact race resolved: ${winner.id}`)
      return { ok: true, id: winner.id, existing: winner, raced: true }
    }
    console.error(
      `[${opts.label}] Contact insert collided on ${violatedConstraint(error) ?? "a unique index"} but no contact was found again`
    )
  } else {
    console.error(`[${opts.label}] Contact creation failed:`, error)
  }
  return { ok: false, error: error ?? { message: "insert returned no row" } }
}

export type InboundSave =
  | { status: "saved"; contactId: string }
  /** The message was already saved (a retry or second delivery of it). */
  | { status: "duplicate" }
  | { status: "lost"; error: DbError }

/**
 * Save a message as it reaches the CRM (a crm_interactions row): a
 * customer's, or one the shop sent from its phone (an echo). If its contact
 * was merged away since it was looked up (23503), the contact is looked up
 * again and the insert retried once on the contact that took over. A 23505
 * is the unique channel_message_id: the same message is already saved.
 */
export async function saveInboundInteraction(
  supabase: AdminClient,
  row: Row & { contact_id: string },
  opts: { refindContact: () => Promise<string | null>; label: string }
): Promise<InboundSave> {
  const first = await supabase.from("crm_interactions").insert(row)
  if (!first.error) return { status: "saved", contactId: row.contact_id }
  if (isUniqueViolation(first.error)) return { status: "duplicate" }
  if (!isForeignKeyViolation(first.error)) return { status: "lost", error: first.error }

  const current = await opts.refindContact()
  if (!current || current === row.contact_id) return { status: "lost", error: first.error }
  console.log(
    `[${opts.label}] Contact ${row.contact_id} was merged while the message was in flight; saving it on ${current}`
  )
  const retry = await supabase.from("crm_interactions").insert({ ...row, contact_id: current })
  if (!retry.error) return { status: "saved", contactId: current }
  if (isUniqueViolation(retry.error)) return { status: "duplicate" }
  return { status: "lost", error: retry.error }
}

/**
 * Save the bot's reply, which the customer already has. The AI takes 5 to
 * 30 s, and a merge of duplicate contacts can delete the contact meanwhile
 * (23503): the reply then goes to the contact that took over, found through
 * the merge log (crm_contact_merged_into) or, when that says nothing, by the
 * customer's number or id (`refindContact`). Unsaved, the inbox would not
 * show it, the bot would not see it in its history and could repeat itself,
 * and follow-ups would think the customer wrote last. A reply that still
 * cannot be saved is logged with its contact and the message it answers
 * (ids only, never the text).
 */
export async function saveSentReply(
  supabase: AdminClient,
  row: Row & { contact_id: string },
  opts: {
    refindContact: () => Promise<string | null>
    label: string
    /** Id of the customer's message the reply answers, for the log. */
    answering: string
  }
): Promise<InboundSave> {
  const saved = await saveInboundInteraction(supabase, row, {
    label: opts.label,
    refindContact: async () =>
      (await mergedInto(supabase, row.contact_id)) ?? (await opts.refindContact()),
  })
  if (saved.status === "lost") {
    console.error(
      `[${opts.label}] Reply sent but NOT saved (contact ${row.contact_id}, answering ${opts.answering}):`,
      describeDbError(saved.error)
    )
  }
  return saved
}

// --- WhatsApp ---------------------------------------------------------------

/** How a Click-to-WhatsApp ad is recorded on the contact. */
export function whatsappAdAttribution(
  referral: MessageReferral | null | undefined
): { source_detail: string; utm_source: string } | null {
  if (!referral) return null
  return {
    source_detail: `Pauta: ${referral.headline ?? referral.source_url ?? referral.source_id ?? "Click-to-WhatsApp"}`,
    utm_source: "meta_ctwa",
  }
}

/**
 * The contact of this WhatsApp address as it is looked up again: by its
 * usual forms, then (phones only) by its key, however the phone was stored.
 * For a contact that a collision or a merge says must exist.
 */
export async function refindWhatsAppContact(
  supabase: AdminClient,
  address: string
): Promise<string | null> {
  return (
    (await findWhatsAppContact(supabase, address)) ??
    (await findWhatsAppContactByKey(supabase, address))
  )
}

/**
 * The contact a WhatsApp message belongs to, created when the customer is
 * new. An existing one (found, or found after a race) gets its updated_at
 * touched and, when the message came from an ad and the contact has no
 * attribution yet (neither source_detail nor utm_source), the ad's: the
 * message carrying the ad can be the one that loses the race. A contact
 * that came from somewhere else first (a web form with its own utm_source)
 * keeps that, as on Instagram and Messenger; the ad stays on the message.
 */
export async function findOrCreateWhatsAppContact(
  supabase: AdminClient,
  opts: { address: string; senderName?: string; referral?: MessageReferral }
): Promise<ContactResolution<{ id: string }>> {
  const attribution = whatsappAdAttribution(opts.referral)
  const resolved = await findOrCreateContact<{ id: string }>({
    label: "WhatsApp",
    find: async () => {
      const id = await findWhatsAppContact(supabase, opts.address)
      return id ? { id } : null
    },
    refind: async () => {
      const id = await refindWhatsAppContact(supabase, opts.address)
      return id ? { id } : null
    },
    create: async () =>
      await supabase
        .from("crm_contacts")
        .insert({
          ...newWhatsAppContact(opts.address, opts.senderName),
          source: "whatsapp",
          source_detail: attribution?.source_detail ?? null,
          utm_source: attribution?.utm_source ?? null,
          city: "Medellin",
          status: "active",
          interests: [],
        })
        .select("id")
        .single(),
  })

  if (resolved.ok && resolved.existing) {
    await supabase
      .from("crm_contacts")
      .update({ updated_at: new Date().toISOString() })
      .eq("id", resolved.id)
    if (attribution) {
      await supabase
        .from("crm_contacts")
        .update(attribution)
        .eq("id", resolved.id)
        .is("source_detail", null)
        .is("utm_source", null)
    }
  }
  return resolved
}

// --- Instagram and Messenger --------------------------------------------------

export interface SocialContact {
  id: string
  utm_source: string | null
}

/**
 * The contact with this Instagram or Messenger id. The oldest one: while
 * copies made before the unique index still exist, every message must land
 * on the same contact, not on whichever the database happens to return.
 */
export async function findContactBySocialId(
  supabase: AdminClient,
  column: "instagram_id" | "facebook_id",
  senderId: string
): Promise<SocialContact | null> {
  const { data, error } = await supabase
    .from("crm_contacts")
    .select("id, utm_source")
    .eq(column, senderId)
    .order("created_at", { ascending: true })
    .limit(1)
  if (error) console.error(`[Contacts] Lookup by ${column} failed:`, error)
  return ((data ?? [])[0] as SocialContact | undefined) ?? null
}

// --- Lead forms (web form, Facebook Lead Ads) ---------------------------------

export interface LeadContact {
  id: string
  first_name: string | null
  last_name: string | null
  email: string | null
  assigned_to: string | null
}

const LEAD_CONTACT_COLUMNS = "id, first_name, last_name, email, assigned_to"

/**
 * The contact a form submission belongs to: by its phone under every stored
 * form (whatsappAddressVariants), or by its email when it brings no phone.
 */
export async function findLeadContact(
  supabase: AdminClient,
  opts: { phone?: string | null; email?: string | null }
): Promise<LeadContact | null> {
  const variants = opts.phone ? whatsappAddressVariants(opts.phone) : []
  if (variants.length > 0) {
    const { data, error } = await supabase
      .from("crm_contacts")
      .select(LEAD_CONTACT_COLUMNS)
      .in("whatsapp_phone", variants)
      .order("updated_at", { ascending: false })
      .limit(1)
    if (error) console.error("[Contacts] Lead lookup by phone failed:", error)
    return ((data ?? [])[0] as LeadContact | undefined) ?? null
  }
  if (opts.email) {
    const { data, error } = await supabase
      .from("crm_contacts")
      .select(LEAD_CONTACT_COLUMNS)
      .eq("email", opts.email)
      .order("created_at", { ascending: true })
      .limit(1)
    if (error) console.error("[Contacts] Lead lookup by email failed:", error)
    return ((data ?? [])[0] as LeadContact | undefined) ?? null
  }
  return null
}

/** findLeadContact, then (with a phone) the contact with the phone's key. */
async function refindLeadContact(
  supabase: AdminClient,
  opts: { phone?: string | null; email?: string | null }
): Promise<LeadContact | null> {
  const found = await findLeadContact(supabase, opts)
  if (found || !opts.phone) return found
  const id = await findWhatsAppContactByKey(supabase, opts.phone)
  if (!id) return null
  const { data } = await supabase
    .from("crm_contacts")
    .select(LEAD_CONTACT_COLUMNS)
    .eq("id", id)
    .limit(1)
  return ((data ?? [])[0] as LeadContact | undefined) ?? null
}

/**
 * The contact for a form submission: the existing one when the customer is
 * already known, a new one (`insert`) otherwise.
 *
 * An existing contact is never overwritten. The web form needs no login:
 * anyone can type a customer's phone into it, so it must not rename them,
 * change their source or attribution, or give them an email: what the
 * person typed stays on the form's interaction (the caller saves it).
 * Lead Ads is not public (Meta sends it, from the person's own account), so
 * it may fill what the contact lacks: an empty email (`fillEmptyEmail`) and
 * a name the system made up (`realName`). The caller adds the lead and the
 * interaction.
 */
export async function findOrCreateLeadContact(
  supabase: AdminClient,
  opts: {
    /** As normalizePhone leaves it. */
    phone?: string | null
    /** Lower-cased and trimmed. */
    email?: string | null
    insert: Row
    label: string
    /** Lead Ads only: give an existing contact without email this one. */
    fillEmptyEmail?: boolean
    /** Lead Ads only: replace a made-up name (isPlaceholderName) with this. */
    realName?: { first_name: string; last_name: string } | null
  }
): Promise<ContactResolution<LeadContact>> {
  const resolved = await findOrCreateContact<LeadContact>({
    label: opts.label,
    find: () => findLeadContact(supabase, opts),
    refind: () => refindLeadContact(supabase, opts),
    create: async () =>
      await supabase.from("crm_contacts").insert(opts.insert).select("id").single(),
  })
  if (!resolved.ok || !resolved.existing) return resolved
  const existing = resolved.existing

  if (opts.fillEmptyEmail && opts.email && !existing.email) {
    await supabase
      .from("crm_contacts")
      .update({ email: opts.email })
      .eq("id", resolved.id)
      .is("email", null)
  }

  const name = opts.realName
  if (
    name &&
    !isPlaceholderName(name.first_name, name.last_name) &&
    isPlaceholderName(existing.first_name, existing.last_name)
  ) {
    // Only while the made-up name is still there: a name someone typed in
    // the CRM meanwhile wins.
    const update = supabase
      .from("crm_contacts")
      .update({ first_name: name.first_name, last_name: name.last_name })
      .eq("id", resolved.id)
    await (existing.first_name === null
      ? update.is("first_name", null)
      : update.eq("first_name", existing.first_name))
  }
  return resolved
}

/**
 * Give the contact the team member a lead was assigned to, unless it already
 * has someone: a returning customer keeps their person.
 */
export async function assignContactIfUnassigned(
  supabase: AdminClient,
  contactId: string,
  memberId: string | null
): Promise<void> {
  if (!memberId) return
  await supabase
    .from("crm_contacts")
    .update({ assigned_to: memberId })
    .eq("id", contactId)
    .is("assigned_to", null)
}
