import { NextRequest, NextResponse } from "next/server"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import {
  resolveAudience,
  planCampaign,
  type AudienceFilter,
  type CampaignMode,
} from "@/lib/marketing/audience"
import {
  sendWhatsAppMessage,
  sendWhatsAppTemplate,
} from "@/lib/integrations/whatsapp"
import {
  openWindowRoutes,
  resolveWhatsAppRoutes,
  type WhatsAppRoute,
} from "@/lib/whatsapp/customer-route"
import { telnyxSendMetadata } from "@/lib/whatsapp/delivery-status"

// ---------------------------------------------------------------------------
// POST /api/campaigns/[id]/send
// Resolves the audience, sends, records per-recipient status and totals.
// Once per phone (a customer saved twice gets it once), from the number that
// phone talks to (305 or old number):
//   - freeform: only customers whose window is open on that number;
//   - template: templates exist only on the old number, so customers of the
//     305 are left out (counted in skippedShopNumber, shown on screen).
// ---------------------------------------------------------------------------

export const maxDuration = 60

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const supabase = createServerSupabaseClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

  const { data: campaign } = await supabase
    .from("crm_campaigns")
    .select("*")
    .eq("id", id)
    .maybeSingle()

  if (!campaign) {
    return NextResponse.json({ error: "Campaña no encontrada" }, { status: 404 })
  }
  if (campaign.status === "sending" || campaign.status === "sent") {
    return NextResponse.json(
      { error: "La campaña ya fue enviada o está en envío" },
      { status: 409 }
    )
  }

  const admin = createAdminClient()
  await admin.from("crm_campaigns").update({ status: "sending" }).eq("id", id)

  // Resolve audience
  const contacts = await resolveAudience(admin, campaign.audience as AudienceFilter)
  const mode: CampaignMode = campaign.mode === "template" ? "template" : "freeform"

  // Which number each customer talks to (and, for free text, whether it may
  // still write them).
  let routes: Map<string, WhatsAppRoute>
  try {
    routes =
      mode === "freeform"
        ? await openWindowRoutes(admin, contacts)
        : await resolveWhatsAppRoutes(admin, contacts)
  } catch (e) {
    console.error("[Campaign] Route lookup failed:", e)
    await admin.from("crm_campaigns").update({ status: "draft" }).eq("id", id)
    return NextResponse.json(
      {
        error:
          "No se pudo revisar por cuál número escribe cada cliente. No se envió nada; intenta de nuevo.",
      },
      { status: 500 }
    )
  }

  const plan = planCampaign(mode, contacts, routes)
  let sent = 0
  let failed = 0
  const skipped = plan.windowClosed + plan.shopNumber

  for (const { contact: c, provider } of plan.send) {
    const personalized =
      mode === "freeform"
        ? (campaign.body as string).replace(/\{nombre\}/gi, c.first_name || "")
        : ""

    // Templates only exist on the old number: provider is "meta".
    const result =
      mode === "template"
        ? await sendWhatsAppTemplate(
            c.whatsapp_phone,
            campaign.template_name as string,
            (campaign.template_lang as string) || "es",
            [c.first_name || ""]
          )
        : await sendWhatsAppMessage(c.whatsapp_phone, personalized, { provider })

    await admin.from("crm_campaign_recipients").upsert(
      {
        campaign_id: id,
        contact_id: c.id,
        status: result.ok ? "sent" : "failed",
        error: result.ok ? null : result.error ?? "error",
        sent_at: result.ok ? new Date().toISOString() : null,
      },
      { onConflict: "campaign_id,contact_id" }
    )

    if (result.ok) {
      sent++
      // Log as an outbound interaction
      await admin.from("crm_interactions").insert({
        contact_id: c.id,
        type: "whatsapp_message",
        direction: "outbound",
        body:
          mode === "freeform"
            ? personalized
            : `[Plantilla: ${campaign.template_name}]`,
        channel_metadata: {
          campaign_id: id,
          marketing: true,
          provider,
          // So a later "not delivered" from Telnyx marks this message.
          ...telnyxSendMetadata(provider, result),
        },
        occurred_at: new Date().toISOString(),
      })
    } else {
      failed++
    }
  }

  await admin
    .from("crm_campaigns")
    .update({
      status: "sent",
      sent_count: sent,
      failed_count: failed,
      skipped_count: skipped,
      sent_at: new Date().toISOString(),
    })
    .eq("id", id)

  return NextResponse.json({
    status: "ok",
    sent,
    failed,
    skipped,
    skippedShopNumber: plan.shopNumber,
    duplicates: plan.duplicates,
  })
}
