// ---------------------------------------------------------------------------
// Catalog context for the Veloce AI agent.
//
// Builds the "CATALOGO ACTUAL" block that gets injected into the agent's
// system prompt, so the bot quotes REAL prices and specs instead of deferring
// every product question to a human. Two sources:
//
//   1. The website (bicicletasveloce.com) — every product, with the price the
//      customer sees there. See web-catalog.ts.
//   2. crm_products — the services (taller, Bike Fit, Indoor Cycling), which
//      the website does not list as priced products.
//
// If the website cannot be read, crm_products is used for everything, exactly
// as before, so the bot never ends up with an empty catalog.
//
// Each product can carry a "Detalle:" line (specs, size chart, price
// conditions) so the bot can answer "que grupo trae?" on its own.
// ---------------------------------------------------------------------------

import { createAdminClient } from "@/lib/supabase/admin"
import { isSendablePhotoUrl } from "@/lib/ai/product-photo"
import {
  formatWebCatalogLines,
  formatWebCatalogParts,
  getWebProducts,
} from "@/lib/ai/web-catalog"

interface DbLine {
  category: string
  line: string
}

let cache: { lines: DbLine[]; fetchedAt: number } | null = null
const CACHE_TTL_MS = 60_000
/** The shop's own name, lowercase — it is never a manufacturer. */
const SHOP_BRAND = "veloce"
/** crm_products categories that stay authoritative even when the website loads. */
const SERVICE_CATEGORIES = new Set(["service", "indoor_cycling"])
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

/** Active crm_products rows, formatted, cached for a minute. */
async function getDbLines(): Promise<DbLine[]> {
  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    return cache.lines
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

    if (error || !data) return cache?.lines ?? []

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
      return {
        category: String(p.category),
        line: `- [${cat}] ${brand}${name} — ${priceStr} (${stock})${sizes}${photo}${detail}`,
      }
    })

    cache = { lines, fetchedAt: Date.now() }
    return lines
  } catch (e) {
    console.error("[CatalogContext] Failed to load catalog:", e)
    return cache?.lines ?? []
  }
}

/**
 * The catalog block for the system prompt.
 *
 * `query` is the recent conversation text: the products it mentions get their
 * full description attached; the rest stay as one line each.
 */
export async function getCatalogBlock(query = ""): Promise<string> {
  const [webProducts, dbLines] = await Promise.all([
    getWebProducts(),
    getDbLines(),
  ])

  const lines: string[] = []
  if (webProducts.length > 0) {
    lines.push(...formatWebCatalogLines(webProducts, query))
    // The website is the price list for products; the CRM keeps the services.
    lines.push(
      ...dbLines
        .filter((l) => SERVICE_CATEGORIES.has(l.category))
        .map((l) => l.line)
    )
  } else {
    lines.push(...dbLines.map((l) => l.line))
  }

  if (lines.length === 0) return ""
  return `## CATALOGO ACTUAL (precios reales, los mismos de bicicletasveloce.com; usa SIEMPRE estos datos)\n${lines.join("\n")}`
}

export const CATALOG_HEADER =
  "## CATALOGO ACTUAL (precios reales, los mismos de bicicletasveloce.com; usa SIEMPRE estos datos)"
export const DETAIL_HEADER =
  "## DETALLE DE LOS PRODUCTOS DE ESTA CONVERSACION (ficha completa de productos del CATALOGO ACTUAL; es su \"Detalle\")"

/**
 * The catalog split for prompt caching. `list` is the same for every
 * conversation (one line per product, plus the services), so the API can cache
 * it between replies; `details` carries the spec sheets of the products this
 * conversation mentions and changes from chat to chat.
 */
export async function getCatalogBlocks(
  query = ""
): Promise<{ list: string; details: string }> {
  const [webProducts, dbLines] = await Promise.all([
    getWebProducts(),
    getDbLines(),
  ])

  const lines: string[] = []
  let details: string[] = []
  if (webProducts.length > 0) {
    const parts = formatWebCatalogParts(webProducts, query)
    lines.push(...parts.lines)
    details = parts.details
    lines.push(
      ...dbLines
        .filter((l) => SERVICE_CATEGORIES.has(l.category))
        .map((l) => l.line)
    )
  } else {
    lines.push(...dbLines.map((l) => l.line))
  }

  return {
    list: lines.length > 0 ? `${CATALOG_HEADER}\n${lines.join("\n")}` : "",
    details: details.length > 0 ? `${DETAIL_HEADER}\n${details.join("\n")}` : "",
  }
}

/** Invalidate the cache (call after a product update if needed). */
export function clearCatalogCache(): void {
  cache = null
}
