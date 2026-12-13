import { NextRequest, NextResponse } from "next/server"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { switchBotFollowingMerge } from "@/lib/inbox/bot-switch"

// ---------------------------------------------------------------------------
// POST /api/contacts/:id/toggle-ai
// Body: { enabled: boolean }
//
// Manually pause or resume the AI auto-reply for a customer: this contact and
// any copy with the same WhatsApp phone (lib/inbox/bot-switch.ts).
// Used by the 🤖 toggle in the inbox conversation header.
//
// A contact merged away while the inbox still showed it is switched on the
// contact it was merged into, and the answer says so (merged_into): the
// operator wants the bot off for that customer, wherever it now lives.
// 404 only when the contact is gone and was never merged.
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
      .select("id")
      .eq("auth_user_id", user.id)
      .eq("is_active", true)
      .single()
    if (!member) {
      return NextResponse.json(
        { success: false, error: "Sin permisos" },
        { status: 403 }
      )
    }

    const body = await request.json()
    const enabled = body?.enabled
    if (typeof enabled !== "boolean") {
      return NextResponse.json(
        { success: false, error: "Se requiere { enabled: boolean }" },
        { status: 400 }
      )
    }

    const outcome = await switchBotFollowingMerge(createAdminClient(), params.id, enabled)
    if (!outcome.ok) {
      return outcome.reason === "not_found"
        ? NextResponse.json(
            { success: false, error: "Contacto no encontrado" },
            { status: 404 }
          )
        : NextResponse.json(
            { success: false, error: "Error interno" },
            { status: 500 }
          )
    }

    return NextResponse.json({
      success: true,
      ai_enabled: enabled,
      ...(outcome.mergedInto ? { merged_into: outcome.mergedInto } : {}),
    })
  } catch (error) {
    console.error("[Toggle AI] Unexpected:", error)
    return NextResponse.json(
      { success: false, error: "Error interno" },
      { status: 500 }
    )
  }
}
