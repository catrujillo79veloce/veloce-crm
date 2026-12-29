// ---------------------------------------------------------------------------
// The contact's city, written one way.
//
// Without accents, like the "Medellin" every contact starts with: the audience
// filter compares with ilike, which does not ignore accents, and a report by
// city must not count "Bogota" and "Bogotá" apart. The ñ stays.
// ---------------------------------------------------------------------------

/** Who told us the city. NULL in the database: nobody, it is the default. */
export type CitySource = "customer" | "form" | "team"

/** What every new contact gets because the column cannot be empty. */
export const DEFAULT_CITY = "Medellin"

const MAX_LENGTH = 40

/** Other names of a city, compared without accents and in lowercase. */
const ALIASES: Record<string, string> = {
  medallo: "Medellin",
  "el poblado": "Medellin",
  poblado: "Medellin",
  laureles: "Medellin",
  "bogota dc": "Bogota",
  "santafe de bogota": "Bogota",
  "santa fe de bogota": "Bogota",
  "santiago de cali": "Cali",
  "cartagena de indias": "Cartagena",
  "san jose de cucuta": "Cucuta",
  "rio negro": "Rionegro",
  retiro: "El Retiro",
  ceja: "La Ceja",
  villavo: "Villavicencio",
  quilla: "Barranquilla",
}

/** What the model (or a form) writes when it does not know the city. */
const NOT_A_CITY =
  /^(no .*|desconocid[ao]|ningun[ao]|sin .*|por confirmar|pendiente|n\/?a|null|undefined|ciudad.*|nombre.*|municipio.*|otr[ao].*|colombia|antioquia|valle del cauca|cundinamarca|aqui.*|exterior)$/

const SMALL_WORDS = new Set(["de", "del", "la", "las", "los", "el", "y"])

function withoutAccents(value: string): string {
  // Decomposed, the ñ is an n plus a tilde (U+0303): that one is kept.
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u0302\u0304-\u036f]/g, "")
    .normalize("NFC")
}

/**
 * The city as it is stored, or null when the text is not one: empty, too
 * long, with digits (an address, a phone) or a "no lo sé".
 */
export function cleanCity(raw: string | null | undefined): string | null {
  if (!raw) return null
  // "Rionegro, Antioquia" / "Pasto (Nariño)" / "Cali - Valle": the first part.
  const first = withoutAccents(raw)
    .split(/[,;(/|\n]|\s[-–]\s/)[0]
    .replace(/[.]/g, "")
    .replace(/[^a-zA-ZñÑ0-9' -]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (first.length < 3 || first.length > MAX_LENGTH || /\d/.test(first)) return null

  const key = first.toLowerCase()
  if (NOT_A_CITY.test(key)) return null
  if (ALIASES[key]) return ALIASES[key]
  return key
    .split(" ")
    .map((word, i) =>
      i > 0 && SMALL_WORDS.has(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)
    )
    .join(" ")
}

/** The city columns of a contact created from a form that asked for it. */
export function formCity(raw: string | null | undefined): {
  city: string
  city_source: CitySource | null
} {
  const city = cleanCity(raw)
  return city ? { city, city_source: "form" } : { city: DEFAULT_CITY, city_source: null }
}
