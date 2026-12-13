import { NextRequest, NextResponse } from "next/server"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { mergeContactsRequest } from "@/lib/contacts/merge-request"

// ---------------------------------------------------------------------------
// POST /api/contacts/:id/merge
// Body: { duplicateId: string }
//
// Calls crm_merge_contacts(p_keeper, p_duplicate, p_reason) with the user's
// session (lib/contacts/merge-request.ts). In one transaction it locks both
// contacts, moves every row that points at the duplicate (messages, leads,
// quotes, appointments, alerts, tags… any table with a foreign key to
// crm_contacts), deletes the duplicate, merges its data into the keeper and
// logs the merge in crm_contact_merges. :id in the URL is the KEEPER — the
// contact that survives.
// ---------------------------------------------------------------------------

export async function POST(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const supabase = createServerSupabaseClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json(
        { success: false, error: "No autorizado" },
        { status: 401 }
      )
    }

    const { data: member } = await supabase
      .from("crm_team_members")
      .select("id, role")
      .eq("auth_user_id", user.id)
      .eq("is_active", true)
      .single()
    if (!member) {
      return NextResponse.json(
        { success: false, error: "Sin permisos" },
        { status: 403 }
      )
    }

    const body = await request.json().catch(() => ({}))
    const { status, body: answer } = await mergeContactsRequest(
      supabase,
      params.id,
      body?.duplicateId
    )
    return NextResponse.json(answer, { status })
  } catch (e) {
    console.error("[Merge] Unexpected:", e)
    return NextResponse.json(
      {
        success: false,
        error:
          "No se pudo completar la fusión. Recarga la página y revisa los contactos antes de intentar de nuevo.",
      },
      { status: 500 }
    )
  }
}
