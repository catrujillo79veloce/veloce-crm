// ---------------------------------------------------------------------------
// The bot books appointments in the CRM agenda.
//
// Until now the bot "captured the intention" and a human confirmed the slot
// later, so nothing was ever written to the agenda. Now:
//
//   1. When the conversation is about scheduling, the prompt gets the REAL
//      free slots of each service for the next days (same calculator the
//      agenda screen uses).
//   2. When the customer picks one, the bot ends its reply with
//        [CITA: servicio | AAAA-MM-DD HH:MM | nombre]
//      We strip the marker, re-check the slot, create the appointment
//      (created_by = "bot") and tell the operator on WhatsApp.
//   3. If the slot was taken in the meantime, the customer is told so instead
//      of receiving a confirmation for an appointment that does not exist.
// ---------------------------------------------------------------------------

import type { SupabaseClient } from "@supabase/supabase-js"
import {
  getServiceAvailability,
  isSlotAvailable,
} from "@/lib/appointments/availability"
import {
  fitsSpecialHours,
  getClosedDates,
  normalizeClosedDates,
} from "@/lib/appointments/closed-dates"
import { recordAdminAlerts, REPLY_HINT, type AlertChannel } from "@/lib/ai/escalation"
import { sendToOperators } from "@/lib/ai/operators"
import { sendPush } from "@/lib/push/send"
import { createAdminClient } from "@/lib/supabase/admin"

type AdminClient = ReturnType<typeof createAdminClient>

const BOGOTA_OFFSET_HOURS = 5 // Colombia is UTC-5 all year
// The calculator counts from UTC midnight, which is the evening before in
// Colombia, so 8 covers today plus the next six days.
const DAYS_AHEAD = 8
const CACHE_TTL_MS = 60_000

/** Services the bot may book, and how it should talk about each. */
export const BOOKABLE_SERVICES: Record<string, string> = {
  bike_fit_retul: "Bike Fit Retul 3D (1 hora)",
  taller_alistada: "Taller: alistada",
  taller_mantenimiento: "Taller: mantenimiento completo",
  asesoria_compra: "Visita a la tienda / asesoria de compra / test ride",
  indoor_cycling: "Clase de Indoor Cycling",
}

/**
 * Workshop services are booked per DAY (a daily quota), not per hour: the
 * "slot" is the opening time, from which the bike can be dropped off.
 */
const DROP_OFF_SERVICES = new Set(["taller_alistada", "taller_mantenimiento"])

export { normalizeClosedDates }

const SCHEDULING_WORDS =
  /agend|cita|reserv|cupo|horario|disponib|bike ?fit|retul|taller|mantenimiento|alistad|revision|clase|indoor|entren|asesor|visita|pasar|test ?ride|probar|cuando puedo|que dia|manana|sabado|lunes|martes|miercoles|jueves|viernes/

function stripAccents(value: string): string {
  return value.normalize("NFD").replace(/[̀-ͯ]/g, "")
}

/** True when the recent conversation is about scheduling something. */
export function isSchedulingConversation(text: string): boolean {
  return SCHEDULING_WORDS.test(stripAccents(text).toLowerCase())
}

// ---------------------------------------------------------------------------
// Dates (Colombia local time)
// ---------------------------------------------------------------------------

const WEEKDAYS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"]
const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"]

/** "2026-12-07" → "lunes 7 de diciembre". */
export function describeLocalDate(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number)
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  return `${WEEKDAYS[dow]} ${d} de ${MONTHS[m - 1]}`
}

/** Today's date in Colombia as "YYYY-MM-DD". */
export function bogotaToday(now: Date): string {
  return new Date(now.getTime() - BOGOTA_OFFSET_HOURS * 3_600_000)
    .toISOString()
    .slice(0, 10)
}

/** A UTC instant as "YYYY-MM-DDTHH:MM" in Colombia. */
function bogotaLocal(date: Date): string {
  return new Date(date.getTime() - BOGOTA_OFFSET_HOURS * 3_600_000).toISOString().slice(0, 16)
}

/** Fits the hours of a day with a special schedule (31-dic: 10 to 3). */
export function fitsShopHours(serviceId: string, start: Date, end: Date): boolean {
  return fitsSpecialHours(
    bogotaLocal(start),
    DROP_OFF_SERVICES.has(serviceId) ? undefined : bogotaLocal(end)
  )
}

/** "2026-12-07 10:00" (Colombia) → the UTC instant, or null if malformed. */
export function parseLocalDateTime(value: string): Date | null {
  const m = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/)
  if (!m) return null
  const [, y, mo, d, h, mi] = m.map(Number)
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null
  const date = new Date(Date.UTC(y, mo - 1, d, h + BOGOTA_OFFSET_HOURS, mi))
  return isNaN(date.getTime()) ? null : date
}

// ---------------------------------------------------------------------------
// 1. The agenda block for the prompt
// ---------------------------------------------------------------------------

let cache: { block: string; fetchedAt: number } | null = null

/** Group "2026-12-07T10:00" slots into one line per day. */
export function formatSlotsByDay(localStarts: string[]): string[] {
  const byDay = new Map<string, string[]>()
  for (const s of localStarts) {
    const [day, time] = s.split("T")
    if (!byDay.has(day)) byDay.set(day, [])
    byDay.get(day)!.push(time)
  }
  return Array.from(byDay.entries()).map(
    ([day, times]) => `  ${describeLocalDate(day)} (${day}): ${times.join(", ")}`
  )
}

/**
 * Free slots per service for the next days, or "" when the conversation is
 * not about scheduling (so most messages do not pay for it).
 */
export async function getAgendaBlock(
  conversationText: string,
  now: Date = new Date()
): Promise<string> {
  if (!isSchedulingConversation(conversationText)) return ""
  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) return cache.block

  try {
    const admin = createAdminClient()
    const supabase = admin as unknown as SupabaseClient
    const closed = new Set(await getClosedDates(supabase))
    const sections = await Promise.all(
      Object.entries(BOOKABLE_SERVICES).map(async ([id, label]) => {
        const all = await getServiceAvailability({
          supabase,
          serviceId: id,
          fromDate: now,
          daysAhead: DAYS_AHEAD,
        })
        const slots = all
          .filter((s) => fitsShopHours(id, new Date(s.starts_at), new Date(s.ends_at)))
          .map((s) => s.starts_at_local)
          .filter((local) => !closed.has(local.slice(0, 10)))
        if (slots.length === 0) return `${label} [${id}]: sin cupos en los proximos dias.`
        return `${label} [${id}]:\n${formatSlotsByDay(slots).join("\n")}`
      })
    )
    const closedSoon = Array.from(closed)
      .filter((d) => d >= bogotaToday(now))
      .sort()
      .slice(0, 6)
    const closedNote =
      closedSoon.length > 0
        ? `\nDias que la tienda NO abre: ${closedSoon.map((d) => `${describeLocalDate(d)} (${d})`).join(", ")}. Ademas de los domingos.\n`
        : ""

    const today = bogotaToday(now)
    const block = `## AGENDA DISPONIBLE (cupos reales de la agenda de Veloce)
Hoy es ${describeLocalDate(today)} (${today}). Horas en formato 24 h, hora de Colombia.
${closedNote}
${sections.join("\n\n")}

Como agendar (esto REEMPLAZA lo de "un asesor te confirma el cupo" para estos servicios):
1. Cuando el cliente quiera agendar, ofrecele DOS o TRES horarios concretos de esta lista, los mas cercanos a lo que pidio. Nunca ofrezcas un horario que no este en la lista.
2. Necesitas su nombre. Si no lo sabes, pidelo junto con el horario.
3. Cuando el cliente ELIJA un horario de la lista, confirmale la cita (servicio, dia y hora) y agrega al FINAL de tu respuesta, en su propia linea:
[CITA: id_del_servicio | AAAA-MM-DD HH:MM | nombre del cliente]
Ejemplo: [CITA: bike_fit_retul | 2026-12-09 10:00 | Juan Perez]
El sistema quita esa linea (el cliente no la ve), guarda la cita en la agenda y le avisa al equipo. Si el horario se ocupo mientras tanto, el sistema se lo dice al cliente.
4. Usa la marca SOLO cuando el cliente ya escogio dia y hora. Si solo pregunta o aun esta decidiendo, NO la pongas. Una sola marca por mensaje.
5. Para cambiar o cancelar una cita ya agendada, no uses esta marca: usa [ASESOR: quiere cambiar o cancelar su cita de <servicio> del <dia>].
6. Para una visita a la tienda, asesoria de compra o test ride usa el servicio asesoria_compra.
7. TALLER (taller_alistada y taller_mantenimiento): el cupo es por DIA, no por hora. La hora de la lista es desde cuando recibimos la bici ese dia. Dile al cliente "te la recibimos el <dia> desde las <hora>" y que puede traerla durante el horario de la tienda; no le digas que tiene cita a una hora exacta. En la marca usa la fecha y la hora tal cual aparecen en la lista. Si no sabes cual de los dos servicios necesita, explicale la diferencia y pregunta antes de agendar. Si quiere traerla HOY mismo, usa [ASESOR: quiere traer la bici hoy al taller].`

    cache = { block, fetchedAt: Date.now() }
    return block
  } catch (e) {
    console.error("[Agenda] Could not build the agenda block:", e)
    return ""
  }
}

// ---------------------------------------------------------------------------
// 2. The [CITA: ...] marker
// ---------------------------------------------------------------------------

const BOOKING_MARKER = /\[CITA:\s*([^\]]*)\]/gi

export interface BookingRequest {
  /** The reply with the marker removed. */
  text: string
  /** The first well-formed request, or null. */
  request: { serviceId: string; localDateTime: string; customerName: string } | null
  /** A marker was present but could not be understood. */
  malformed: boolean
}

export function extractBookingRequest(reply: string): BookingRequest {
  let request: BookingRequest["request"] = null
  let malformed = false

  const stripped = reply.replace(BOOKING_MARKER, (_m, inner: string) => {
    if (request) return ""
    const parts = String(inner ?? "")
      .split("|")
      .map((p) => p.trim())
    const [serviceId, when, name = ""] = parts
    if (serviceId && BOOKABLE_SERVICES[serviceId] && when && parseLocalDateTime(when)) {
      request = { serviceId, localDateTime: when, customerName: name }
    } else {
      malformed = true
    }
    return ""
  })

  const text = stripped
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  return { text, request, malformed: malformed && !request }
}

// ---------------------------------------------------------------------------
// 3. Create the appointment
// ---------------------------------------------------------------------------

export const SLOT_TAKEN_REPLY =
  "Uy, ese horario se acaba de ocupar 😕 Dime otro dia u hora que te sirva y te lo agendo de una."

export interface BookingOutcome {
  /** What to send the customer. */
  text: string
  booked: boolean
}

function describeLocalDateTime(localDateTime: string, serviceId?: string): string {
  const [day, time] = localDateTime.trim().split(/[ T]/)
  return serviceId && DROP_OFF_SERVICES.has(serviceId)
    ? `${describeLocalDate(day)} (trae la bici desde las ${time})`
    : `${describeLocalDate(day)} a las ${time}`
}

/**
 * Apply a booking marker found in a bot reply. Returns the text to send:
 * the bot's own confirmation when the appointment was created, or a
 * "that slot was just taken" message when it could not be.
 */
export async function applyBookingRequest(params: {
  supabase: AdminClient
  reply: string
  contactId: string
  contactName: string
  channel: AlertChannel
}): Promise<BookingOutcome> {
  const { supabase, reply, contactId, contactName, channel } = params
  const parsed = extractBookingRequest(reply)

  if (!parsed.request) {
    if (parsed.malformed) {
      // The bot told the customer the appointment is set but we could not
      // read it: a human has to step in, the customer must not be left with
      // a booking that does not exist.
      await notifyOperator({
        contactId,
        channel,
        text: `⚠️ *Cita sin registrar*\n\n👤 *${contactName}*\nEl bot quiso agendar una cita pero no pude leer el horario. Revisa la conversación y agéndala a mano.`,
      })
    }
    return { text: parsed.text, booked: false }
  }

  const { serviceId, localDateTime, customerName } = parsed.request
  const startsAt = parseLocalDateTime(localDateTime)!
  const db = supabase as unknown as SupabaseClient

  // Webhook retries: the same customer, service and time is the same booking.
  const { data: already } = await supabase
    .from("crm_appointments")
    .select("id")
    .eq("contact_id", contactId)
    .eq("service_id", serviceId)
    .eq("starts_at", startsAt.toISOString())
    .in("status", ["scheduled", "confirmed"])
    .limit(1)
  if (already && already.length > 0) return { text: parsed.text, booked: true }

  const closed = await getClosedDates(db)
  const isClosedDay = closed.includes(localDateTime.trim().slice(0, 10))
  const check =
    startsAt.getTime() > Date.now() && !isClosedDay
      ? await isSlotAvailable({ supabase: db, serviceId, startsAt })
      : {
          available: false as const,
          reason: isClosedDay ? "Shop closed that day" : "In the past",
          endsAt: undefined,
        }

  if (
    !check.available ||
    !check.endsAt ||
    !fitsShopHours(serviceId, startsAt, check.endsAt)
  ) {
    console.warn(`[Agenda] Slot refused for ${contactId}:`, check.reason)
    return { text: SLOT_TAKEN_REPLY, booked: false }
  }

  const name = customerName || contactName
  const { error } = await supabase.from("crm_appointments").insert({
    contact_id: contactId,
    service_id: serviceId,
    starts_at: startsAt.toISOString(),
    ends_at: check.endsAt.toISOString(),
    created_by: "bot",
    customer_notes: `Agendada por el bot (${channel}). Cliente: ${name}`,
  })

  if (error) {
    console.error("[Agenda] Could not save the appointment:", error)
    await notifyOperator({
      contactId,
      channel,
      text: `⚠️ *Cita sin registrar*\n\n👤 *${name}*\n${BOOKABLE_SERVICES[serviceId]} — ${describeLocalDateTime(localDateTime, serviceId)}\nEl bot la confirmó al cliente pero no se pudo guardar. Agéndala a mano.`,
    })
    return { text: parsed.text, booked: false }
  }

  cache = null // the slot is no longer free
  await notifyOperator({
    contactId,
    channel,
    text: `📅 *Cita agendada por el bot*\n\n${BOOKABLE_SERVICES[serviceId]}\n🗓 ${describeLocalDateTime(localDateTime, serviceId)}\n👤 *${name}*\n\n${REPLY_HINT}`,
    push: `${BOOKABLE_SERVICES[serviceId]} — ${describeLocalDateTime(localDateTime, serviceId)} — ${name}`,
  })
  return { text: parsed.text, booked: true }
}

async function notifyOperator(params: {
  contactId: string
  channel: AlertChannel
  text: string
  push?: string
}): Promise<void> {
  try {
    const [, wa] = await Promise.allSettled([
      params.push
        ? sendPush({
            title: "📅 Cita nueva",
            body: params.push.slice(0, 160),
            url: "/agenda",
            tag: `cita-${params.contactId}`,
            urgency: "high",
          })
        : Promise.resolve(null),
      sendToOperators(params.text),
    ])
    if (wa.status === "fulfilled" && wa.value.ok) {
      await recordAdminAlerts({
        messageIds: wa.value.messageIds,
        contactId: params.contactId,
        channel: params.channel,
        kind: "message",
      })
    }
  } catch (e) {
    console.error("[Agenda] Operator notice failed:", e)
  }
}
