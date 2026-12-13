import { NextRequest, NextResponse } from "next/server"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { mergeFailure } from "@/lib/contacts/merge-errors"

// ---------------------------------------------------------------------------
// POST /api/contacts/:id/merge
// Body: { duplicateId: string }
//
// Calls crm_merge_contacts(p_keeper, p_duplicate, p_reason) with the user's
// session. In one transaction it locks both contacts, moves every row that
// points at the duplicate (messages, leads, quotes, appointments, alerts,
// tags… any table with a foreign key to crm_contacts), deletes the
// duplicate, merges its data into the keeper and logs the merge in
// crm_contact_merges. :id in the URL is the KEEPER — the contact that survives.
// ---------------------------------------------------------------------------

interface MergeResult {
  keeper_id?: string
  removed_id?: string
  moved_counts?: Record<string, number>
  dropped_counts?: Record<string, number>
}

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
    const duplicateId = body?.duplicateId
    if (!duplicateId || typeof duplicateId !== "string") {
      return NextResponse.json(
        { success: false, error: "Se requiere duplicateId" },
        { status: 400 }
      )
    }
    if (duplicateId === params.id) {
      return NextResponse.json(
        { success: false, error: "No puedes fusionar un contacto consigo mismo" },
        { status: 400 }
      )
    }

    // Atomic: on any error nothing changed.
    const { data, error } = await supabase.rpc("crm_merge_contacts", {
      p_keeper: params.id,
      p_duplicate: duplicateId,
      p_reason: "dialog",
    })

    if (error) {
      console.error("[Merge] RPC error:", error)
      const failure = mergeFailure(error)
      return NextResponse.json(
        { success: false, error: failure.error },
        { status: failure.status }
      )
    }

    const result = (data ?? {}) as MergeResult
    console.log("[Merge] Contact merged:", {
      keeper: params.id,
      removed: duplicateId,
      moved: result.moved_counts,
      dropped: result.dropped_counts,
    })
    return NextResponse.json({
      success: true,
      keeper_id: result.keeper_id ?? params.id,
      removed_id: result.removed_id ?? duplicateId,
      moved_counts: result.moved_counts ?? {},
      dropped_counts: result.dropped_counts ?? {},
    })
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
