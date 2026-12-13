import { NextRequest, NextResponse } from "next/server"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { switchBotForCustomer } from "@/lib/inbox/bot-switch"

// ---------------------------------------------------------------------------
// POST /api/contacts/:id/toggle-ai
// Body: { enabled: boolean }
//
// Manually pause or resume the AI auto-reply for a customer: this contact and
// any copy with the same WhatsApp phone (lib/inbox/bot-switch.ts).
// Used by the 🤖 toggle in the inbox conversation header.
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

    // A contact merged away (or deleted) while the inbox still shows it:
    // switching "it" would change nothing, so say so instead of "done".
    const admin = createAdminClient()
    const { data: contact, error: lookupError } = await admin
      .from("crm_contacts")
      .select("id")
      .eq("id", params.id)
      .maybeSingle()
    if (lookupError && lookupError.code !== "22P02") {
      console.error("[Toggle AI] Contact lookup failed:", lookupError)
      return NextResponse.json(
        { success: false, error: "Error interno" },
        { status: 500 }
      )
    }
    if (!contact) {
      return NextResponse.json(
        { success: false, error: "Contacto no encontrado" },
        { status: 404 }
      )
    }

    await switchBotForCustomer(admin, params.id, enabled)

    return NextResponse.json({ success: true, ai_enabled: enabled })
  } catch (error) {
    console.error("[Toggle AI] Unexpected:", error)
    return NextResponse.json(
      { success: false, error: "Error interno" },
      { status: 500 }
    )
  }
}
