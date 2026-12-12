import { NextRequest, NextResponse } from "next/server"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import {
  planCampaign,
  resolveAudience,
  type AudienceFilter,
  type CampaignMode,
} from "@/lib/marketing/audience"
import {
  openWindowRoutes,
  resolveWhatsAppRoutes,
} from "@/lib/whatsapp/customer-route"

// ---------------------------------------------------------------------------
// POST /api/campaigns/preview  { audience, mode? }
// Counts PHONES (a customer saved as two contacts counts once):
//   total      — phones in the audience
//   recipients — phones that would get this campaign (same rule as sending)
//   within24h  — phones whose window is open on the number they talk to
//   shopNumber — mode "template": phones that talk to the 305 and get no
//                template, because templates exist only on the old number
// ---------------------------------------------------------------------------

export async function POST(request: NextRequest) {
  const supabase = createServerSupabaseClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const body = await request.json().catch(() => ({}))
  const audience = (body.audience ?? {}) as AudienceFilter
  const mode: CampaignMode = body.mode === "template" ? "template" : "freeform"

  const admin = createAdminClient()
  const contacts = await resolveAudience(admin, audience)

  try {
    // Free text needs only the open windows (one cheap read); a template
    // needs every customer's number, which also says whose window is open.
    const routes =
      mode === "template"
        ? await resolveWhatsAppRoutes(admin, contacts)
        : await openWindowRoutes(admin, contacts)
    const plan = planCampaign(mode, contacts, routes)
    const total = plan.send.length + plan.windowClosed + plan.shopNumber
    const within24h =
      mode === "template"
        ? planCampaign("freeform", contacts, routes).send.length
        : plan.send.length

    return NextResponse.json({
      total,
      recipients: plan.send.length,
      within24h,
      ...(mode === "template" ? { shopNumber: plan.shopNumber } : {}),
    })
  } catch (e) {
    console.error("[Campaign preview] Route lookup failed:", e)
    return NextResponse.json(
      { error: "No se pudo revisar por cuál número escribe cada cliente." },
      { status: 500 }
    )
  }
}
