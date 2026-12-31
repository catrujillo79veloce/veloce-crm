// ---------------------------------------------------------------------------
// Holiday notes for the sales bot (December 2026 – January 2027).
//
// A small block that goes into the LIVE (uncached) part of the prompt, so it
// turns itself on and off by date and never touches the cached rules. Dates
// are Colombia dates (bogotaToday). After 4-ene it returns "" and the bot is
// back to normal with no deploy needed.
// ---------------------------------------------------------------------------

import { bogotaToday, describeLocalDate } from "@/lib/ai/agenda"

/** Special days, by Colombia date (YYYY-MM-DD). The text is told as is. */
const SPECIAL_DAYS: Record<string, string> = {
  "2026-12-24": "la tienda abre de 10:00 AM a 5:00 PM",
  "2026-12-25": "la tienda NO abre (es festivo, Navidad)",
  "2026-12-26":
    "todavia no esta confirmado si la tienda abre; si preguntan por ese dia, di que un asesor les confirma el horario",
  "2026-12-31":
    "la tienda abre de 10:00 AM a 3:00 PM (jornada corta por fin de ano). Ese dia NO hay clases de Indoor en el centro de entrenamiento ni Bike Fit: si lo piden para ese dia, dilo y ofrece otro",
  "2027-01-01": "la tienda NO abre (es festivo, Ano Nuevo)",
  "2027-01-02":
    "la tienda NO abre aunque sea sabado. Volvemos el lunes 4 de enero de 2027 a las 10:00 AM",
  "2027-01-04":
    "la tienda abre normal, de 10:00 AM a 7:00 PM, pero ese dia NO hay clases de Indoor en el centro de entrenamiento: si piden clase para ese dia, dilo y ofrece otro",
}

export function getSeasonBlock(now: Date = new Date()): string {
  const today = bogotaToday(now)
  const lines: string[] = []

  let greeting = ""
  if (today >= "2026-12-01" && today <= "2026-12-26") {
    greeting = "¡Feliz Navidad de parte de todo el equipo de Veloce! 🎄"
  } else if (today >= "2026-12-30" && today <= "2027-01-01") {
    greeting = "¡Feliz Año Nuevo de parte de todo el equipo de Veloce! 🥂"
  }
  if (greeting) {
    lines.push(
      `- SALUDO DE TEMPORADA: cuando la conversacion se este cerrando (el cliente se despide, da las gracias, queda de pasar por la tienda o ya separo/agendo), termina tu mensaje con un saludo corto como "${greeting}". Va AL FINAL, despues de responder lo que pregunto. Solo UNA vez por conversacion: si ya aparece en el historial, no lo repitas. No lo pongas en la primera respuesta ni en mensajes donde todavia estas asesorando.`
    )
  }

  const upcoming = Object.entries(SPECIAL_DAYS).filter(([d]) => d >= today)
  for (const [day, text] of upcoming) {
    lines.push(
      `- HORARIO ESPECIAL: el ${describeLocalDate(day)} (${day}) ${text}. Si el cliente pregunta por ese dia o quiere pasar o agendar ese dia, dile esto (manda sobre el horario normal).`
    )
  }

  if (lines.length === 0) return ""
  return `## TEMPORADA (vale solo para estas fechas; hoy es ${describeLocalDate(today)})\n${lines.join("\n")}`
}
