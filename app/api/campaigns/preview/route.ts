import { NextRequest, NextResponse } from "next/server"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { resolveAudience, type AudienceFilter } from "@/lib/marketing/audience"
import {
  openWindowRoutes,
  resolveWhatsAppRoutes,
} from "@/lib/whatsapp/customer-route"

// ---------------------------------------------------------------------------
// POST /api/campaigns/preview  { audience, mode? }
// Returns total audience with WhatsApp + how many have their 24h window open
// on the number they talk to (the freeform-eligible subset). With
// mode "template", also how many talk to the 305: they get no template,
// because templates exist only on the old number.
// ---------------------------------------------------------------------------

export async function POST(request: NextRequest) {
  const supabase = createServerSupabaseClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const body = await request.json().catch(() => ({}))
  const audience = (body.audience ?? {}) as AudienceFilter

  const admin = createAdminClient()
  const contacts = await resolveAudience(admin, audience)
  const within = await openWindowRoutes(admin, contacts)

  let shopNumber: number | undefined
  if (body.mode === "template") {
    const routes = await resolveWhatsAppRoutes(admin, contacts)
    shopNumber = Array.from(routes.values()).filter(
      (r) => r.provider === "telnyx"
    ).length
  }

  return NextResponse.json({
    total: contacts.length,
    within24h: within.size,
    ...(shopNumber !== undefined ? { shopNumber } : {}),
  })
}
