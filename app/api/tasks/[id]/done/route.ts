import { NextRequest, NextResponse } from "next/server"
import { createServerSupabaseClient } from "@/lib/supabase/server"

// ---------------------------------------------------------------------------
// PATCH /api/tasks/<id>/done  { done: boolean }
//
// The circle in the task list. A plain endpoint and not a server action on
// purpose: Next runs server actions one at a time and, on navigation, throws
// away the ones still waiting — ticking twenty tasks and leaving the screen
// lost the last ones. Each action also re-read the whole page.
//
// Access: middleware.ts only lets active team members reach /api/, and the
// row policies on crm_tasks check it again.
// ---------------------------------------------------------------------------
export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const body = await request.json().catch(() => null)
  if (typeof body?.done !== "boolean") {
    return NextResponse.json(
      { success: false, error: "Falta 'done'" },
      { status: 400 }
    )
  }

  const { data, error } = await createServerSupabaseClient()
    .from("crm_tasks")
    .update(
      body.done
        ? { status: "completed", completed_at: new Date().toISOString() }
        : { status: "pending", completed_at: null }
    )
    .eq("id", params.id)
    .select("updated_at")

  if (error) {
    console.error("[Task done] Error:", error)
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    )
  }
  if (!data?.length) {
    return NextResponse.json(
      { success: false, error: "Tarea no encontrada" },
      { status: 404 }
    )
  }
  return NextResponse.json({ success: true, updated_at: data[0].updated_at })
}
