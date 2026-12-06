// ---------------------------------------------------------------------------
// Active ad campaigns for the Veloce AI agent.
//
// A customer who taps a Click-to-WhatsApp ad arrives with the ad attached
// (see `referral` in the webhooks). But many ask about "la promo que vi en
// Instagram" with nothing attached, and the bot had no idea what was running.
//
// The list lives in crm_app_settings under the key "active_campaigns", as a
// JSON array of { nombre, detalle }, so it can be refreshed without a deploy.
// ---------------------------------------------------------------------------

import { createAdminClient } from "@/lib/supabase/admin"

export interface ActiveCampaign {
  /** What the ad is about, e.g. "Orbea Oiz H30". */
  nombre: string
  /** What it says or offers, in a sentence or two. */
  detalle?: string
}

const SETTING_KEY = "active_campaigns"
const CACHE_TTL_MS = 5 * 60_000
const MAX_CAMPAIGNS = 15

let cache: { block: string; fetchedAt: number } | null = null

/** Keep only well-formed entries; anything else is ignored, never thrown. */
export function normalizeCampaigns(value: unknown): ActiveCampaign[] {
  if (!Array.isArray(value)) return []
  const campaigns: ActiveCampaign[] = []
  for (const item of value) {
    if (!item || typeof item !== "object") continue
    const c = item as Record<string, unknown>
    const nombre = typeof c.nombre === "string" ? c.nombre.trim() : ""
    if (!nombre) continue
    const detalle = typeof c.detalle === "string" ? c.detalle.trim() : ""
    campaigns.push(detalle ? { nombre, detalle } : { nombre })
    if (campaigns.length >= MAX_CAMPAIGNS) break
  }
  return campaigns
}

export function formatCampaignsBlock(campaigns: ActiveCampaign[]): string {
  if (campaigns.length === 0) return ""
  const lines = campaigns.map((c) =>
    c.detalle ? `- ${c.nombre}: ${c.detalle}` : `- ${c.nombre}`
  )
  return `## ANUNCIOS ACTIVOS EN INSTAGRAM Y FACEBOOK (lo que el cliente pudo haber visto)
Si el cliente habla de "el anuncio", "la promo", "la publicidad", "el video" o "lo que vi en Instagram" sin decir de que producto, lo mas probable es que sea uno de estos: preguntale cual vio si no queda claro, y responde sobre ese producto.
Los PRECIOS siguen saliendo solo del CATALOGO ACTUAL. Si el cliente menciona un precio de un anuncio que no coincide con el catalogo, dile el precio vigente del catalogo y pide confirmacion a un asesor con la marca [ASESOR: ...].
${lines.join("\n")}`
}

/** Prompt block with the running campaigns, or "" when none are configured. */
export async function getCampaignsBlock(): Promise<string> {
  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    return cache.block
  }

  try {
    const supabase = createAdminClient()
    const { data, error } = await supabase
      .from("crm_app_settings")
      .select("value")
      .eq("key", SETTING_KEY)
      .maybeSingle()

    if (error) {
      console.error("[Campaigns] Lookup failed:", error)
      return cache?.block ?? ""
    }

    const block = formatCampaignsBlock(normalizeCampaigns(data?.value))
    cache = { block, fetchedAt: Date.now() }
    return block
  } catch (e) {
    console.error("[Campaigns] Lookup threw:", e)
    return cache?.block ?? ""
  }
}
