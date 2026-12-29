// ---------------------------------------------------------------------------
// The bot finds out which city the customer is in, and saves it.
//
// Every contact is created with city "Medellin", so nobody could tell which
// city of an ad campaign actually buys (Meta does not say where a
// conversation came from either). Now the prompt carries one of three blocks:
//
//   - we know the city      → do not ask; sell with it (shipping or visit).
//   - we do not, never asked → ask once, as the closing question.
//   - we do not, asked       → do not ask again; note it if they say it.
//
// When the customer says it the bot ends its reply with
//     [CIUDAD: nombre]
// which is stripped before sending and stored with city_source = 'customer'.
//
// Nothing here may cost a reply: if the contact cannot be read or saved, the
// bot answers as it always did.
// ---------------------------------------------------------------------------

import { cleanCity } from "@/lib/contacts/city"
import type { createAdminClient } from "@/lib/supabase/admin"

type AdminClient = ReturnType<typeof createAdminClient>

type Turn = { role: "user" | "assistant"; content: string }

const CITY_MARKER = /\[CIUDAD:?\s*([^\]]*)\]/gi

/** Did we already ask? Read from our own messages, not left to the model. */
const ASKED_CITY =
  /\b(en|de|desde|para|a) (que|cual) (ciudad|municipio)\b|\bcual es tu ciudad\b|\b(de|desde) donde (nos )?(escribes|eres)\b|\bdonde (estas|te encuentras|vives|la enviamos|te la enviamos)\b/

export function alreadyAskedCity(history: Turn[]): boolean {
  return history.some(
    (m) =>
      m.role === "assistant" &&
      ASKED_CITY.test(m.content.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase())
  )
}

export interface CityRequest {
  /** The reply with the marker removed. */
  text: string
  /** The city the customer said, ready to store; null when none was marked. */
  city: string | null
}

/** Take the [CIUDAD: ...] marker out of a reply. */
export function extractCity(reply: string): CityRequest {
  let city: string | null = null
  let found = false
  const stripped = reply.replace(CITY_MARKER, (_m, inner: string) => {
    found = true
    city = city ?? cleanCity(inner)
    return ""
  })
  // Untouched when there was no marker, so nothing else changes in a reply.
  if (!found) return { text: reply, city: null }
  return {
    text: stripped
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    city,
  }
}

const HOW_TO_MARK = `Cuando el cliente DIGA en que ciudad o municipio esta (o pida el envio a su ciudad), agrega al FINAL de tu respuesta, en su propia linea:
[CIUDAD: nombre del municipio]
Ejemplo: [CIUDAD: Bogota]
El sistema quita esa linea (el cliente no la ve) y la guarda en su ficha; tu mensaje debe tener sentido sin ella, nunca mandes solo la marca. Solo el municipio, sin barrio ni departamento; si nombra un barrio de Medellin, es Medellin. Ponla SOLO con lo que el cliente dijo de si mismo: nunca la deduzcas del anuncio, del numero de telefono ni de la ubicacion de la tienda.`

/** The block of the prompt about this customer's city. */
export function cityBlock(params: { knownCity: string | null; asked: boolean }): string {
  if (params.knownCity) {
    return `## CIUDAD DEL CLIENTE
El cliente esta en ${params.knownCity}. NO le preguntes la ciudad. Usala para cerrar: si esta en Medellin o en un municipio cercano (Valle de Aburra u Oriente antioqueno) invitalo a la tienda; si esta mas lejos, ofrecele el envio en vez de la visita.
Si dice que ahora esta en otra ciudad, agrega al final, en su propia linea: [CIUDAD: nombre del municipio]`
  }
  if (params.asked) {
    return `## CIUDAD DEL CLIENTE
Todavia no la sabemos y YA se la preguntaste: no se la vuelvas a preguntar.
${HOW_TO_MARK}`
  }
  return `## CIUDAD DEL CLIENTE
Todavia no la sabemos. Preguntasela UNA vez, con naturalidad, en la primera respuesta en la que le des informacion o precio de un producto. Primero responde lo que pregunto; despues cierra con la pregunta de la ciudad y para que sirve: "En que ciudad estas? Asi te digo si te la enviamos o la ves en la tienda".
- En ese mensaje la pregunta de la ciudad ES la pregunta de cierre (reemplaza la de la regla 11b y el paso de la regla 12): no hagas dos preguntas en el mismo mensaje.
- NO se la preguntes si solo saludo y no sabes que busca, si pregunta por taller, Bike Fit, clases o una cita, si ya esta pagando o separando, si esta molesto o si se esta despidiendo. En esos casos sigue normal y se la preguntas despues.
- Si en el mensaje que vas a responder ya dijo su ciudad, no se la preguntes.
${HOW_TO_MARK}`
}

/**
 * The city block for a contact, or "" when it cannot be read (the bot then
 * answers without asking).
 */
export async function getCityBlock(
  supabase: AdminClient,
  contactId: string,
  history: Turn[]
): Promise<string> {
  try {
    const { data, error } = await supabase
      .from("crm_contacts")
      .select("city, city_source")
      .eq("id", contactId)
      .maybeSingle()
    if (error || !data) {
      if (error) console.error("[City] Could not read the contact's city:", error)
      return ""
    }
    const contact = data as { city: string | null; city_source: string | null }
    return cityBlock({
      knownCity: contact.city_source ? cleanCity(contact.city) : null,
      asked: alreadyAskedCity(history),
    })
  } catch (e) {
    console.error("[City] Could not read the contact's city:", e)
    return ""
  }
}

/**
 * Store what the customer said. A city someone of the team typed is not
 * overwritten: they may know better than a sentence in a chat.
 */
export async function saveCustomerCity(
  supabase: AdminClient,
  contactId: string,
  city: string | null
): Promise<void> {
  if (!city) return
  try {
    const { error } = await supabase
      .from("crm_contacts")
      .update({ city, city_source: "customer" })
      .eq("id", contactId)
      .or("city_source.is.null,city_source.neq.team")
    if (error) console.error("[City] Could not save the city:", error)
    else console.log(`[City] ${contactId}: ${city}`)
  } catch (e) {
    console.error("[City] Could not save the city:", e)
  }
}
