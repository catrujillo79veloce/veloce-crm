// ---------------------------------------------------------------------------
// Web catalog for the Veloce AI agent.
//
// The store's website (bicicletasveloce.com) is where products and prices are
// kept up to date. Its home page embeds the whole catalog as a
// `const productos = [ ... ]` literal, which every product page is generated
// from. Reading that list here means the bot quotes the same price the
// customer sees on the site, with no second catalog to maintain by hand.
//
// The literal is JavaScript, not JSON (unquoted keys), so it is parsed with
// JSON5 — never evaluated.
//
// All ~100 products go into the prompt as one compact line each. The long
// part (description, specs, size chart) is attached only to the few products
// the conversation is actually about, so the prompt stays small.
// ---------------------------------------------------------------------------

import JSON5 from "json5"

const SITE = (
  process.env.WEB_CATALOG_URL ?? "https://www.bicicletasveloce.com"
).replace(/\/+$/, "")

const CACHE_TTL_MS = 10 * 60_000
const FETCH_TIMEOUT_MS = 6_000
/** Fewer products than this means the page changed shape, not the catalog. */
const MIN_PLAUSIBLE_PRODUCTS = 5
/** How many products get their full description in one prompt. */
const MAX_DETAILED = 5
const MAX_DETAIL_CHARS = 1_800

export interface WebProduct {
  cat: string
  marca: string
  nombre: string
  /** "$24.900.000", "Desde $899.000", or "" when quoted per configuration. */
  precio: string
  antes?: string
  hasta?: string
  resumen?: string
  desc?: string
  specs?: string[]
  tallas?: string[]
  tallaNota?: string
  variantes?: { color: string }[]
  guia?: { cols?: string[]; filas?: string[][]; nota?: string }
  outlet?: boolean
  test?: boolean
  fit?: boolean
  foto?: string
}

let cache: { products: WebProduct[]; fetchedAt: number } | null = null

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Cut the `[ ... ]` that follows `const productos =` out of the page, by
 * walking brackets and skipping over string contents. Indentation-agnostic,
 * so reformatting the page does not break it.
 */
function sliceProductsLiteral(html: string): string | null {
  const marker = html.search(/const\s+productos\s*=\s*\[/)
  if (marker === -1) return null
  const start = html.indexOf("[", marker)

  let depth = 0
  let quote: string | null = null
  for (let i = start; i < html.length; i++) {
    const ch = html[i]
    if (quote) {
      if (ch === "\\") i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch
    else if (ch === "[" || ch === "{") depth++
    else if (ch === "]" || ch === "}") {
      depth--
      if (depth === 0) return html.slice(start, i + 1)
    }
  }
  return null
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : ""
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.map(str).filter(Boolean) : []
}

/** Extract the product list from the website's home page HTML. */
export function parseProductsFromHtml(html: string): WebProduct[] {
  const literal = sliceProductsLiteral(html)
  if (!literal) return []

  let raw: unknown
  try {
    raw = JSON5.parse(literal)
  } catch (e) {
    console.error("[WebCatalog] Could not parse the product list:", e)
    return []
  }
  if (!Array.isArray(raw)) return []

  const products: WebProduct[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const p = item as Record<string, unknown>
    const marca = str(p.marca)
    const nombre = str(p.nombre)
    if (!marca || !nombre) continue

    const guia =
      p.guia && typeof p.guia === "object"
        ? (p.guia as Record<string, unknown>)
        : null

    products.push({
      cat: str(p.cat),
      marca,
      nombre,
      precio: str(p.precio),
      antes: str(p.antes) || undefined,
      hasta: str(p.hasta) || undefined,
      resumen: str(p.resumen) || undefined,
      desc: str(p.desc) || undefined,
      specs: strList(p.specs),
      tallas: strList(p.tallas),
      tallaNota: str(p.tallaNota) || undefined,
      variantes: Array.isArray(p.variantes)
        ? p.variantes
            .map((v) => ({ color: str((v as Record<string, unknown>)?.color) }))
            .filter((v) => v.color)
        : [],
      guia: guia
        ? {
            cols: strList(guia.cols),
            filas: Array.isArray(guia.filas)
              ? guia.filas.map(strList).filter((f) => f.length > 0)
              : [],
            nota: str(guia.nota) || undefined,
          }
        : undefined,
      outlet: p.outlet === true,
      test: p.test === true,
      fit: p.fit === true,
      foto: str(p.foto) || undefined,
    })
  }
  return products
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

/**
 * The website's products, cached for a few minutes. On a failed refresh the
 * previous list is kept (a slightly old price list beats none); with nothing
 * cached it returns [] and the caller falls back to the CRM's own catalog.
 */
export async function getWebProducts(): Promise<WebProduct[]> {
  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    return cache.products
  }

  try {
    const res = await fetch(`${SITE}/`, {
      cache: "no-store",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)

    const products = parseProductsFromHtml(await res.text())
    if (products.length < MIN_PLAUSIBLE_PRODUCTS) {
      throw new Error(`only ${products.length} products found`)
    }

    cache = { products, fetchedAt: Date.now() }
    return products
  } catch (e) {
    console.error("[WebCatalog] Refresh failed:", e)
    return cache?.products ?? []
  }
}

/** Test hook / manual refresh. */
export function clearWebCatalogCache(): void {
  cache = null
}

// ---------------------------------------------------------------------------
// Names, links, photos
// ---------------------------------------------------------------------------

function stripAccents(value: string): string {
  return value.normalize("NFD").replace(/[̀-ͯ]/g, "")
}

/** "Colnago V5Rs" — brand is not repeated when the name already carries it. */
export function webProductName(p: WebProduct): string {
  return p.nombre.toLowerCase().includes(p.marca.toLowerCase())
    ? p.nombre
    : `${p.marca} ${p.nombre}`
}

/** Same slug rule the website uses for /producto/<slug>. */
export function webProductUrl(p: WebProduct): string {
  const slug = stripAccents(`${p.marca} ${p.nombre}`)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return `${SITE}/producto/${slug}`
}

/** Absolute URL of the product's main photo, or null. */
export function webProductPhotoUrl(p: WebProduct): string | null {
  if (!p.foto) return null
  if (/^https?:\/\//i.test(p.foto)) return p.foto
  return `${SITE}/${p.foto.replace(/^\/+/, "")}`
}

// ---------------------------------------------------------------------------
// Relevance: which products is this conversation about?
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(
  (
    "de la el los las un una unos unas y o a en con por para que es son me te se lo le mi tu su " +
    "al del como mas pero si no ya hay tiene tienen tengo quiero quisiera busco necesito info " +
    "informacion precio precios cuanto cuesta vale valor hola buenas buenos dias tardes noches " +
    "gracias favor bici bicis bicicleta bicicletas esta este esa ese eso esto cual cuales " +
    "disponible disponibles talla tallas color colores foto fotos veloce tienda"
  ).split(" ")
)

function tokenize(value: string): string[] {
  return stripAccents(value)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
}

/**
 * Rank products by how much of their name, brand and category the customer's
 * recent messages mention. Model names weigh most ("F7", "Oiz"), then the
 * brand, then the category ("casco", "gravel").
 */
export function pickRelevantProducts(
  products: WebProduct[],
  query: string,
  limit = MAX_DETAILED
): WebProduct[] {
  const q = new Set(tokenize(query))
  if (q.size === 0) return []

  const scored = products
    .map((p, index) => {
      const nameTokens = tokenize(p.nombre)
      const brandTokens = tokenize(p.marca)
      const catTokens = tokenize(p.cat)

      let score = 0
      for (const t of nameTokens) if (q.has(t)) score += 3
      for (const t of brandTokens) if (q.has(t)) score += 2
      for (const t of catTokens) if (q.has(t)) score += 1
      // "cascos", "zapatillas" → singular category names
      for (const t of catTokens) if (q.has(`${t}s`)) score += 1
      return { p, score, index }
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)

  return scored.slice(0, limit).map((s) => s.p)
}

// ---------------------------------------------------------------------------
// Prompt formatting
// ---------------------------------------------------------------------------

function priceText(p: WebProduct): string {
  if (!p.precio) return "precio segun configuracion (lo cotiza un asesor)"
  if (p.hasta) return `${p.precio} hasta ${p.hasta} segun color o version`
  if (p.antes) return `${p.precio} (antes ${p.antes}, OFERTA)`
  return p.precio
}

/** One compact catalog line. */
export function formatWebProductLine(p: WebProduct): string {
  const parts = [`- [${p.cat || "Producto"}] ${webProductName(p)} — ${priceText(p)}`]
  if (p.tallas && p.tallas.length > 0) parts.push(`tallas: ${p.tallas.join(", ")}`)
  if (p.variantes && p.variantes.length > 0) {
    parts.push(`colores: ${p.variantes.map((v) => v.color).join(", ")}`)
  }
  if (p.outlet) parts.push("OUTLET (hasta agotar existencias)")
  if (p.test) parts.push("disponible para TEST RIDE")
  if (p.fit) parts.push("incluye Bike Fit Retul gratis")
  if (webProductPhotoUrl(p)) parts.push("FOTO disponible")
  parts.push(webProductUrl(p))
  return parts.join(" | ")
}

const GEOMETRY_QUESTION = /geometr|reach|stack|medidas|tubo|angulo|vainas/

/** The long part: description, specs and how to pick a size. */
export function formatWebProductDetail(p: WebProduct, query = ""): string {
  const parts: string[] = []
  // Hard facts first: if the cap below cuts something, it is the narrative
  // description, never the spec list or the size guide.
  if (p.resumen) parts.push(p.resumen)
  if (p.specs && p.specs.length > 0) {
    parts.push(`Especificaciones: ${p.specs.join("; ")}.`)
  }
  if (p.tallaNota) parts.push(`Nota de tallas: ${p.tallaNota}.`)

  const guia = p.guia
  if (guia?.filas && guia.filas.length > 0) {
    const cols = guia.cols ?? []
    const wantsGeometry = GEOMETRY_QUESTION.test(
      stripAccents(query).toLowerCase()
    )
    const rows = wantsGeometry
      ? guia.filas
      : guia.filas.filter((f) => /estatura/i.test(f[0] ?? ""))
    for (const row of rows) {
      const [label, ...values] = row
      const pairs = values.map((v, i) => (cols[i] ? `${cols[i]}: ${v}` : v))
      parts.push(`${label} por talla → ${pairs.join(", ")}`)
    }
    if (guia.nota) parts.push(guia.nota)
  }
  if (p.desc) parts.push(p.desc)

  const detail = parts.join(" ").replace(/\s+/g, " ").trim()
  return detail.length > MAX_DETAIL_CHARS
    ? detail.slice(0, MAX_DETAIL_CHARS).trimEnd() + "…"
    : detail
}

/**
 * Catalog lines for every web product, with a "Detalle:" line under the ones
 * the conversation is about.
 */
export function formatWebCatalogLines(
  products: WebProduct[],
  query: string
): string[] {
  const detailed = new Set(pickRelevantProducts(products, query))
  return products.map((p) => {
    const line = formatWebProductLine(p)
    if (!detailed.has(p)) return line
    const detail = formatWebProductDetail(p, query)
    return detail ? `${line}\n  Detalle: ${detail}` : line
  })
}

/**
 * The same catalog split in two, so the prompt can cache the part that does
 * not change between conversations:
 *   - `lines`: one line per product, identical for every customer (cacheable);
 *   - `details`: the full spec sheet of the products this conversation is about.
 */
export function formatWebCatalogParts(
  products: WebProduct[],
  query: string
): { lines: string[]; details: string[] } {
  const detailed = new Set(pickRelevantProducts(products, query))
  const lines = products.map((p) => formatWebProductLine(p))
  const details: string[] = []
  for (const p of products) {
    if (!detailed.has(p)) continue
    const detail = formatWebProductDetail(p, query)
    if (detail) details.push(`- ${webProductName(p)}\n  Detalle: ${detail}`)
  }
  return { lines, details }
}
