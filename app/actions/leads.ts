"use server"

import { revalidatePath } from "next/cache"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { stageChange } from "@/lib/leads/stage"
import { topOfStage } from "@/lib/leads/position"
import type { Lead, LeadStatus, Priority, ContactSource } from "@/lib/types"

export interface LeadsByStatus {
  [status: string]: Lead[]
}

export async function getLeads(): Promise<LeadsByStatus> {
  const supabase = createServerSupabaseClient()

  const { data, error } = await supabase
    .from("crm_leads")
    // Only what the board and its edit form show: this travels to the phone
    // for every lead on each visit.
    .select(`
      id, contact_id, title, status, priority, source, assigned_to,
      estimated_value, position, score, expected_close_date, lost_reason, created_at,
      contact:crm_contacts(id, first_name, last_name, phone, avatar_url),
      assigned_member:crm_team_members!crm_leads_assigned_to_fkey(id, full_name, avatar_url)
    `)
    // Newest first: almost every lead shares the same position, so without
    // this their order was arbitrary — and the database returns 1,000 rows at
    // most, so it has to be the oldest that fall off.
    .order("created_at", { ascending: false })

  if (error) {
    console.error("Error fetching leads:", error)
    return {}
  }

  const grouped: LeadsByStatus = {}
  const statuses: LeadStatus[] = [
    "new",
    "contacted",
    "qualified",
    "proposal",
    "negotiation",
    "won",
    "lost",
  ]

  for (const status of statuses) {
    grouped[status] = []
  }

  // Array.sort is stable: inside one position the newest stays on top.
  const rows = ((data || []) as unknown as Lead[]).sort(
    (a, b) => a.position - b.position
  )

  for (const lead of rows) {
    const status = lead.status
    if (!grouped[status]) {
      grouped[status] = []
    }
    grouped[status].push(lead)
  }

  return grouped
}

export async function getLead(id: string): Promise<Lead | null> {
  const supabase = createServerSupabaseClient()

  const { data, error } = await supabase
    .from("crm_leads")
    .select(`
      *,
      contact:crm_contacts(id, first_name, last_name, email, phone, avatar_url, city, source, cycling_experience),
      assigned_member:crm_team_members!crm_leads_assigned_to_fkey(id, full_name, email, avatar_url)
    `)
    .eq("id", id)
    .single()

  if (error) {
    console.error("Error fetching lead:", error)
    return null
  }

  return data as Lead
}

export interface CreateLeadInput {
  contact_id: string
  title: string
  priority: Priority
  estimated_value: number | null
  source?: ContactSource | null
  assigned_to?: string | null
  expected_close_date?: string | null
}

export async function createLead(input: CreateLeadInput): Promise<{ data: Lead | null; error: string | null }> {
  const supabase = createServerSupabaseClient()

  const { data, error } = await supabase
    .from("crm_leads")
    .insert({
      ...input,
      status: "new" as LeadStatus,
      position: await topOfStage(supabase, "new"),
      score: 0,
    })
    .select(`
      *,
      contact:crm_contacts(id, first_name, last_name, email, phone, avatar_url),
      assigned_member:crm_team_members!crm_leads_assigned_to_fkey(id, full_name, email, avatar_url)
    `)
    .single()

  if (error) {
    console.error("Error creating lead:", error)
    return { data: null, error: error.message }
  }

  revalidatePath("/leads")
  return { data: data as Lead, error: null }
}

export interface UpdateLeadInput {
  title?: string
  priority?: Priority
  estimated_value?: number | null
  assigned_to?: string | null
  source?: ContactSource | null
  expected_close_date?: string | null
  lost_reason?: string | null
  score?: number
  /** Only when the stage changes: the lead goes to the top of that column. */
  status?: LeadStatus
}

export async function updateLead(
  id: string,
  input: UpdateLeadInput
): Promise<{ data: Lead | null; error: string | null }> {
  const supabase = createServerSupabaseClient()

  const { data, error } = await supabase
    .from("crm_leads")
    .update(
      input.status
        ? {
            ...input,
            ...stageChange(input.status),
            position: await topOfStage(supabase, input.status),
          }
        : input
    )
    .eq("id", id)
    .select(`
      *,
      contact:crm_contacts(id, first_name, last_name, email, phone, avatar_url),
      assigned_member:crm_team_members!crm_leads_assigned_to_fkey(id, full_name, email, avatar_url)
    `)
    .single()

  if (error) {
    console.error("Error updating lead:", error)
    return { data: null, error: error.message }
  }

  revalidatePath("/leads")
  return { data: data as Lead, error: null }
}

/** Reorders a lead inside its own column: next to the lead it was dropped
 *  under (that one's position), or first when there is none. The stage (and
 *  with it the close date) only changes through updateLead. */
export async function updateLeadPosition(
  id: string,
  status: LeadStatus,
  abovePosition: number | null
): Promise<{ success: boolean; error: string | null }> {
  const supabase = createServerSupabaseClient()

  const { error } = await supabase
    .from("crm_leads")
    .update({ position: abovePosition ?? (await topOfStage(supabase, status)) })
    .eq("id", id)

  if (error) {
    console.error("Error updating lead position:", error)
    return { success: false, error: error.message }
  }

  revalidatePath("/leads")
  return { success: true, error: null }
}

export async function deleteLead(id: string): Promise<{ success: boolean; error: string | null }> {
  const supabase = createServerSupabaseClient()

  const { error } = await supabase.from("crm_leads").delete().eq("id", id)

  if (error) {
    console.error("Error deleting lead:", error)
    return { success: false, error: error.message }
  }

  revalidatePath("/leads")
  return { success: true, error: null }
}

export async function getTeamMembers() {
  const supabase = createServerSupabaseClient()

  const { data, error } = await supabase
    .from("crm_team_members")
    .select("id, full_name, email, avatar_url")
    .eq("is_active", true)
    .order("full_name")

  if (error) {
    console.error("Error fetching team members:", error)
    return []
  }

  return data || []
}
