// ---------------------------------------------------------------------------
// Catalog context for the Veloce AI agent.
//
// Fetches the active product catalog from crm_products and formats it as a
// compact text block that gets injected into the agent's system prompt, so
// the bot can quote REAL prices and availability instead of deferring every
// product question to a human.
//
// Each product also carries its description (specs, size chart, price
// conditions) on a "Detalle:" line, so the bot can answer "que grupo trae?"
// instead of deferring to a human.
//
// The catalog is small (~10-30 products), so we inject all of it rather than
// doing keyword retrieval. A 60-second in-memory cache avoids hitting the DB
// on every inbound message during a busy conversation burst.
// ---------------------------------------------------------------------------

import { createAdminClient } from "@/lib/supabase/admin"
import { isSendablePhotoUrl } from "@/lib/ai/product-photo"

interface CatalogCacheEntry {
  block: string
  fetchedAt: number
}

let cache: CatalogCacheEntry | null = null
const CACHE_TTL_MS = 60_000
/** The shop's own name, lowercase — it is never a manufacturer. */
const SHOP_BRAND = "veloce"
/**
 * Cap per product so one very long description cannot bloat every request.
 * The longest today is ~640 chars (a full spec sheet plus size chart).
 */
const MAX_DESCRIPTION_CHARS = 900

/** Collapse a multi-line description into one prompt-friendly line. */
export function formatDescription(raw: string | null | undefined): string {
  if (!raw) return ""
  const oneLine = raw
    .replace(/[•·]/g, " ")
    .split(/\r?\n+/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("; ")
    .replace(/:;/g, ":")
  if (oneLine.length <= MAX_DESCRIPTION_CHARS) return oneLine
  return oneLine.slice(0, MAX_DESCRIPTION_CHARS).trimEnd() + "…"
}

function fmtCop(n: number): string {
  return "$" + Math.round(n).toLocaleString("es-CO")
}

const CATEGORY_LABELS: Record<string, string> = {
  road_bike: "Ruta",
  mtb: "MTB",
  gravel: "Gravel",
  urban: "Urbana",
  accessories: "Accesorios",
  components: "Componentes",
  clothing: "Ropa",
  indoor_cycling: "Indoor Cycling",
  service: "Servicio",
}

export async function getCatalogBlock(): Promise<string> {
  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    return cache.block
  }

  try {
    const supabase = createAdminClient()
    const { data, error } = await supabase
      .from("crm_products")
      .select(
        "name, brand, category, description, price, sale_price, in_stock, stock_quantity, sizes, image_url"
      )
      .eq("is_active", true)
      .order("category", { ascending: true })
      .order("price", { ascending: false })

    if (error || !data || data.length === 0) {
      return ""
    }

    const lines = data.map((p) => {
      const cat = CATEGORY_LABELS[p.category as string] ?? p.category
      const priceStr = p.sale_price
        ? `${fmtCop(Number(p.sale_price))} (antes ${fmtCop(Number(p.price))}, OFERTA)`
        : fmtCop(Number(p.price))
      const stock = p.in_stock ? "disponible" : "agotado"
      const sizes =
        Array.isArray(p.sizes) && p.sizes.length > 0
          ? ` | tallas: ${(p.sizes as string[]).join(", ")}`
          : ""
      // Most names already carry the brand ("Orbea Wild M-20", "Casco Kask
      // Protone"), so prefixing blindly produced "Orbea Orbea Wild M-20" —
      // which the bot echoed back, including inside the [FOTO: ...] marker,
      // where a doubled name matches no product.
      const name = String(p.name)
      const brandName = p.brand ? String(p.brand) : ""
      // "Veloce" is the shop, not a manufacturer, so prefixing it to our own
      // services read as "Veloce Mantenimiento eBike" — and the bot echoed
      // that name into the [FOTO: ...] marker, where it matches no product.
      const isOwnBrand = brandName.toLowerCase() === SHOP_BRAND
      const brand =
        brandName &&
        !isOwnBrand &&
        !name.toLowerCase().includes(brandName.toLowerCase())
          ? `${brandName} `
          : ""
      // Marks the products the bot is allowed to send a photo of. A product
      // with no image — or one in a format Meta refuses to deliver — stays
      // unmarked, so the bot never promises a picture we cannot attach.
      const photo = isSendablePhotoUrl(p.image_url as string | null)
        ? " | FOTO disponible"
        : ""
      const description = formatDescription(p.description as string | null)
      const detail = description ? `\n  Detalle: ${description}` : ""
      return `- [${cat}] ${brand}${name} — ${priceStr} (${stock})${sizes}${photo}${detail}`
    })

    const block = `## CATALOGO ACTUAL (precios reales, usa SIEMPRE estos datos)\n${lines.join("\n")}`

    cache = { block, fetchedAt: Date.now() }
    return block
  } catch (e) {
    console.error("[CatalogContext] Failed to load catalog:", e)
    return ""
  }
}

/** Invalidate the cache (call after a product update if needed). */
export function clearCatalogCache(): void {
  cache = null
}
