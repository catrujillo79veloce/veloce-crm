import { NextRequest, NextResponse } from "next/server"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { contactSearchFilters } from "@/lib/contacts/search-terms"

// ---------------------------------------------------------------------------
// GET /api/contacts/search?q=...&exclude=<id>&active=1
// Lightweight contact search used by the merge dialog and the contact picker
// of leads and tasks. Every word typed has to match, across name, email, phone, IG/FB.
// ---------------------------------------------------------------------------

export async function GET(request: NextRequest) {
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

  const q = request.nextUrl.searchParams.get("q")?.trim() ?? ""
  const exclude = request.nextUrl.searchParams.get("exclude") ?? ""
  const filters = contactSearchFilters(q)
  if (q.length < 2 || filters.length === 0) {
    return NextResponse.json({ success: true, items: [] })
  }

  let query = supabase
    .from("crm_contacts")
    .select(
      "id, first_name, last_name, email, phone, whatsapp_phone, facebook_id, instagram_id, source, status, avatar_url, created_at"
    )
    .order("first_name")
    .order("last_name")
    .limit(25)

  // Several or=() filters are ANDed: one per word.
  for (const filter of filters) query = query.or(filter)
  // The picker only offers active contacts; filtered here so the others do
  // not use up the 25 rows.
  if (request.nextUrl.searchParams.get("active") === "1") {
    query = query.eq("status", "active")
  }
  if (exclude) query = query.neq("id", exclude)

  const { data, error } = await query
  if (error) {
    console.error("[Contacts Search] Error:", error)
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    )
  }

  return NextResponse.json({ success: true, items: data ?? [] })
}
