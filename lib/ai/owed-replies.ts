// ---------------------------------------------------------------------------
// Respuestas pendientes: the bot picks up a chat the shop left half-finished.
//
// Someone from the shop answers from the phone, the customer writes back, and
// nobody ever answers again. The bot stays quiet because the shop's message
// paused it, and when the pause runs out nothing re-reads the conversation:
// the pause only expires when the customer writes ANOTHER message, which a
// customer who is waiting for an answer has no reason to do. Two real
// customers were left like that in the first week on the 305 — one of them
// had just sent the documents an asesor asked him for.
//
// This job finds those threads and answers them. It is deliberately narrow:
//
//   - A PERSON wrote the last outbound message. A thread the bot itself left
//     unanswered is a different bug (a guard dropped the reply, or the AI was
//     down); it is counted in the log as `bot_wrote_last_before` /
//     `no_previous_outbound` and left alone, so it stays visible.
//   - The customer wrote after them and nobody answered — judged on the whole
//     BURST of their messages, not the last one. Three messages six seconds
//     apart ending in "Gracias 🙏" are a request, not a goodbye.
//   - They are really waiting: the burst has something to answer and is not
//     only a closing "listo, muchas gracias".
//   - The asesor's last word is readable. A voice note the bot cannot hear
//     could have promised anything, so the bot does not answer over it: an
//     operator is pinged instead.
//   - The human takeover pause has expired (MIN_AGE_MINUTES is
//     TAKEOVER_EXPIRY_MINUTES plus a few, so a person who is typing right now
//     is never talked over), the 24-hour window is still open, it is daytime
//     in Colombia, and every ordinary gate the bot obeys — global pause, the
//     per-contact pause on every copy, do_not_contact, operator numbers.
//
// WhatsApp only, for now. Instagram and Messenger candidates are counted in
// the log (`channel_not_supported`) so whether to cover them is decided on
// evidence rather than guessed.
//
// The reply itself is sent by sendBotReply — the same function the live
// webhook uses — so the product photo, Telnyx's delivery ids, the `answering`
// link and the one-shot resend of an undelivered message all behave exactly
// as in a normal reply, and cannot drift from it.
//
// Turn it off without a deploy: crm_app_settings key
// "owed_replies_enabled" = false.
// ---------------------------------------------------------------------------

import { extractBookingRequest } from "@/lib/ai/agenda"
import { HISTORY_COLUMNS, buildAIInput, toConversationHistory } from "@/lib/ai/build-ai-input"
import { extractAdvisorRequest, isAdminPhone, sendAdvisorAlert } from "@/lib/ai/escalation"
import { formatReplyForChannel } from "@/lib/ai/format-reply"
import { crmContactUrl } from "@/lib/ai/notify-admin"
import { extractPhotoRequest, findProductPhoto } from "@/lib/ai/product-photo"
import { replyStillWanted } from "@/lib/ai/reply-guards"
import { shouldAIReply, TAKEOVER_EXPIRY_MINUTES } from "@/lib/ai/should-reply"
import { generateAgentResponse, NO_FOLLOWUP } from "@/lib/ai/veloce-agent"
import type { createAdminClient } from "@/lib/supabase/admin"
import { routeForContactIds, samePhoneGroups } from "@/lib/whatsapp/customer-route"
import { blocksAnAnswer, phoneMediaKind, phoneMediaName } from "@/lib/whatsapp/phone-media"
import { sendBotReply } from "@/lib/whatsapp/process-inbound"

type AdminClient = ReturnType<typeof createAdminClient>

/**
 * How old the customer's newest message must be before the bot answers it.
 *
 * Derived from the takeover pause, never a number of its own: while the pause
 * is running a person is (or was just) handling the chat, and a run that
 * started before it expired must not answer on top of them. The few extra
 * minutes cover a webhook that lands late and a pause written moments after
 * the message it followed.
 */
export const MIN_AGE_MINUTES = TAKEOVER_EXPIRY_MINUTES + 5
/** Past this the 24-hour WhatsApp window is about to close: nothing can be sent. */
export const MAX_AGE_HOURS = 23

/** Colombia (UTC-5, no DST) hours this job may write in. */
const OPEN_HOUR = 7
const CLOSE_HOUR = 20

/**
 * Deliberately small. This writes to customers nobody answered, which should
 * be a handful a month; a run that wants to send more than this has found
 * something the rules did not foresee, and stopping is the right answer.
 */
const MAX_PER_RUN = 3
const CONCURRENCY = 2
/** Stop starting new work after this long (the route allows 300 s). */
const TIME_BUDGET_MS = 40_000
/** Candidate rows to read; newest first, so a cap drops the oldest. */
const CANDIDATE_LIMIT = 300
const IDS_PER_QUERY = 100

const TYPE = "whatsapp_message"
const OTHER_TYPES = ["instagram_message", "facebook_message"]

export interface ThreadRow {
  direction: string
  body: string | null
  occurred_at: string
  media_type?: string | null
  media_caption?: string | null
  transcription?: string | null
  vision_caption?: string | null
  channel_message_id?: string | null
  team_member_id?: string | null
  contact_id?: string
  channel_metadata?: unknown
  /**
   * The contact's `ai_paused_at`, attached by the run before shouldAIReply
   * can clear it, so the decision below stays a pure function.
   */
  contactPausedAt?: string | null
}

function meta(row: ThreadRow): Record<string, unknown> {
  return row.channel_metadata && typeof row.channel_metadata === "object"
    ? (row.channel_metadata as Record<string, unknown>)
    : {}
}

// ---------------------------------------------------------------------------
// Closing messages
// ---------------------------------------------------------------------------

/**
 * Words that end a conversation rather than ask for something. "bueno" and
 * "dale" are in here because they are what a customer actually answers to
 * "ya te envío la información" — without them the bot writes a sales pitch on
 * top of an asesor who is mid-handoff.
 */
const CLOSING_WORDS = new Set([
  "gracias", "graciass", "grax", "mil", "muchas", "muchisimas", "ok", "oka",
  "okay", "okey", "vale", "listo", "lista", "perfecto", "perfecta",
  "excelente", "genial", "bueno", "buenas", "buena", "dale", "sip", "si",
  "no", "ya", "chao", "chau", "bendiciones", "bendicion", "amen", "saludos",
  "igualmente", "de", "nada", "con", "gusto", "claro", "hasta", "luego",
  "pronto", "bye", "thanks", "abrazo", "feliz", "dia", "tarde", "noche",
  "finde", "y", "muy", "super", "a", "ah", "oh", "va", "voy",
])

/** Lowercase, without accents, emoji or punctuation. */
function plainWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
}

/**
 * True when the message only closes the conversation — "listo, muchas
 * gracias 🙏", a bare 👍, "vale". Five of the six real threads that end with
 * the customer's message are exactly this, so getting this right is most of
 * what keeps the job from being a nuisance.
 *
 * Long messages are never closers: "Gracias, y la talla 53 la tienen?" says
 * thanks and asks a question.
 */
export function isClosingOnly(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  if (trimmed.length > 40) return false
  const words = plainWords(trimmed)
  // Only emoji or punctuation: 👍, 🙏, ❤️
  if (words.length === 0) return true
  if (words.length > 6) return false
  return words.every((w) => CLOSING_WORDS.has(w))
}

/** What the bot could answer in this message: text, a transcription, a caption. */
function answerableText(row: ThreadRow): string | null {
  const parts = [row.body, row.transcription, row.vision_caption, row.media_caption]
    .map((p) => (p ?? "").trim())
    .filter(Boolean)
  return parts.length > 0 ? parts.join(" ") : null
}

/**
 * True when a person from the shop wrote this outbound message.
 *
 * A POSITIVE test, on purpose. The tempting shortcut — "anything the bot did
 * not generate" — also matches review requests, campaign sends and lifecycle
 * messages, so every customer who answered a marketing blast and got no reply
 * would count as "the shop answered and abandoned them", which is precisely
 * the write-to-many-customers-at-once failure this job must not have. These
 * three cover everything that writes a human reply: the inbox
 * (lib/inbox/send-whatsapp.ts), the shop's own phone (process-echo.ts) and
 * answering an alert from WhatsApp (lib/ai/escalation.ts).
 */
export function writtenByAPerson(row: ThreadRow): boolean {
  const m = meta(row)
  return !!row.team_member_id || m.human_reply === true || m.via === "admin_whatsapp_reply"
}

/**
 * A voice note (or video) from the shop that the bot cannot read.
 *
 * Messages sent from the WhatsApp Business app arrive as an echo whose body is
 * a placeholder — "[audio enviado desde el celular]" — with no media_type, no
 * media_url and nothing to transcribe (lib/integrations/telnyx.ts). Whoever
 * recorded it may have quoted a price, promised a photo or agreed on a time;
 * answering over it would contradict the shop. So the bot does not answer, and
 * a person is told instead.
 *
 * Checked on the BODY, and kept that way: the rows saved before 16-dic have
 * media_type null (that is why the live bot used to read the placeholder
 * literally and answer over it — fixed in `build-ai-input.ts`, which now
 * labels it, and in `process-echo.ts`, which saves the kind). The body rule
 * matches both the old rows and the new ones, and is wider than the
 * placeholder the phone sends today.
 *
 * What blocks the answer is in `blocksAnAnswer` (`lib/whatsapp/phone-media.ts`):
 * a voice note, a video, a document, a location or a contact card. A photo does
 * not — the conversation around it usually says what it shows, and it reaches
 * the model with a label telling it to hand over if the customer asks about the
 * photo itself. A document is the opposite case: from a bike shop it is a quote,
 * the content a bot is most likely to contradict while feeling sure of itself.
 *
 * A caption changes nothing: it is the asesor's words about a file, not the
 * file. Only a transcription means the content itself is known.
 */
export function unreadableFromThePhone(row: ThreadRow): boolean {
  if (row.transcription) return false
  if (blocksAnAnswer(row.media_type)) return true
  if (blocksAnAnswer(phoneMediaKind(row.body))) return true
  // Wider than today's placeholder, for anything saved in another shape.
  return /^\[(audio|video|voice|voz)\b[^\]]*\]$/i.test((row.body ?? "").trim())
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

export type OwedReplyDecision =
  | { send: true; messageId: string; contactId: string; customerText: string }
  /** `alert` asks for an operator ping instead of silence. */
  | { send: false; reason: string; alert?: string; contactId?: string }

/**
 * Decide, from one thread (newest first), whether the bot owes this customer
 * an answer. Pure — the rows and the time are passed in — so every rule above
 * is tested against the real threads this was written for.
 */
export function decideOwedReply(thread: ThreadRow[], now: Date): OwedReplyDecision {
  // The app's own greeting and away message are in the thread but nobody
  // wrote them: they are neither the shop answering nor an answer owed.
  const rows = thread.filter((row) => meta(row).automated !== true)
  if (rows.length === 0) return { send: false, reason: "empty_thread" }
  if (rows[0].direction !== "inbound") return { send: false, reason: "nobody_waiting" }

  // Everything the customer has written since the last message out. The live
  // bot answers their newest message with the earlier ones as history; judging
  // the newest ALONE is what made every first draft of this skip the customer
  // who asked for a second-hand bike for his son and then said "Gracias 🙏".
  const burst: ThreadRow[] = []
  let previous: ThreadRow | null = null
  for (const row of rows) {
    if (row.direction === "inbound") burst.push(row)
    else {
      previous = row
      break
    }
  }

  const newest = burst[0]
  const contactId = newest.contact_id

  if (!previous) return { send: false, reason: "no_previous_outbound", contactId }
  if (!writtenByAPerson(previous)) {
    // The bot wrote last and the customer's answer went unanswered: a real
    // bug, but a different one — answering it here would hide it. Anything
    // else (a campaign, a review request, a lifecycle message) is not the
    // shop answering at all, and is counted apart so a blast that leaves
    // many customers unanswered is visible as what it is.
    return {
      send: false,
      reason: meta(previous).ai_generated === true ? "bot_wrote_last_before" : "not_a_human_reply",
      contactId,
    }
  }

  const ageMinutes = (now.getTime() - Date.parse(newest.occurred_at)) / 60_000
  if (ageMinutes < MIN_AGE_MINUTES) return { send: false, reason: "too_soon", contactId }
  if (ageMinutes > MAX_AGE_HOURS * 60) return { send: false, reason: "window_closed", contactId }

  // A person acted AFTER the customer wrote, so they were on it. This is the
  // only trace of an echo WhatsApp sent us and we failed to save: process-echo
  // pauses the bot even when saving the message itself fails.
  if (
    newest.contactPausedAt &&
    Date.parse(newest.contactPausedAt) > Date.parse(newest.occurred_at)
  ) {
    return { send: false, reason: "person_acted_after", contactId }
  }

  const texts = burst.map(answerableText).filter((t): t is string => t !== null)
  if (texts.length === 0) return { send: false, reason: "nothing_to_answer", contactId }
  if (texts.every((t) => isClosingOnly(t))) {
    return { send: false, reason: "just_a_closer", contactId }
  }

  if (unreadableFromThePhone(previous)) {
    const what = phoneMediaName(previous.media_type ?? phoneMediaKind(previous.body))
    return {
      send: false,
      reason: "asesor_voice_note",
      contactId,
      alert: `Le enviaste ${what} y el cliente respondio: "${texts.join(" / ").slice(0, 200)}". Nadie le ha contestado. El bot no responde porque no sabe que le mandaste.`,
    }
  }

  if (!newest.channel_message_id) return { send: false, reason: "no_message_id", contactId }
  if (!contactId) return { send: false, reason: "no_contact_id" }

  return {
    send: true,
    messageId: newest.channel_message_id,
    contactId,
    customerText: texts.join(" / ").slice(0, 200),
  }
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** 07:00–20:00 Colombia: the bot never writes to anyone at 3 a.m. */
export function withinWritingHours(now: Date): boolean {
  const hour = new Date(now.getTime() - 5 * 3_600_000).getUTCHours()
  return hour >= OPEN_HOUR && hour < CLOSE_HOUR
}

export interface OwedRepliesResult {
  enabled: boolean
  considered: number
  sent: number
  alerted: number
  skipped: Record<string, number>
}

/** What a run talks to besides the database; tests pass stand-ins. */
export interface OwedRepliesDeps {
  write: typeof generateAgentResponse
  send: typeof sendBotReply
  photo: typeof findProductPhoto
  advisorAlert: typeof sendAdvisorAlert
  isOperator: (phone: string) => Promise<boolean>
}

const LIVE: OwedRepliesDeps = {
  write: generateAgentResponse,
  send: sendBotReply,
  photo: findProductPhoto,
  advisorAlert: sendAdvisorAlert,
  isOperator: isAdminPhone,
}

/**
 * What the model is told before the customer's message. It is answering late,
 * which a normal reply never is, and it must not guess at what an asesor
 * already promised.
 */
const LATE_ANSWER_INSTRUCTION = `[Instruccion del sistema, NO es un mensaje del cliente. Este cliente escribio hace rato y NADIE le respondio: un asesor de Veloce lo venia atendiendo y se quedo sin contestar. Responde tu ahora, con estas reglas:
- Empieza reconociendo la demora en pocas palabras ("Disculpa la demora", "Perdon por la espera") y sigue de una con la respuesta. Sin excusas largas.
- Responde lo que el cliente pregunto, con los datos del CATALOGO ACTUAL. Si pregunto varias cosas, respondelas todas.
- NO inventes ni des por hecho nada de lo que el asesor le dijo o le prometio. Si la respuesta depende de eso (un precio que acordaron, algo que le iban a enviar, un descuento, un cambio de cita, una financiacion, una bicicleta usada o algo que no esta en el catalogo), NO lo respondas tu: usa la marca [ASESOR: motivo] para que un asesor retome.
- No uses la marca [CITA: ...]: si el cliente quiere agendar o cambiar una cita, usa [ASESOR: ...].
- Nunca repitas datos personales del cliente (cedula, correo, telefono) en tu mensaje.
- Si de verdad no hay nada que responder (solo se despidio, o ya le respondieron), contesta unicamente ${NO_FOLLOWUP}.

El mensaje del cliente es:]

`

interface CandidateContact {
  id: string
  whatsapp_phone?: string | null
  ai_paused_at?: string | null
}

export async function runOwedReplies(
  supabase: AdminClient,
  now: Date = new Date(),
  deps: OwedRepliesDeps = LIVE
): Promise<OwedRepliesResult> {
  const result: OwedRepliesResult = {
    enabled: true,
    considered: 0,
    sent: 0,
    alerted: 0,
    skipped: {},
  }
  const skip = (reason: string) => {
    result.skipped[reason] = (result.skipped[reason] ?? 0) + 1
  }
  const done = () => {
    console.log("[OwedReplies]", JSON.stringify(result))
    return result
  }

  // --- Off switch (no deploy needed) ---
  const { data: setting } = await supabase
    .from("crm_app_settings")
    .select("value")
    .eq("key", "owed_replies_enabled")
    .maybeSingle()
  if (setting?.value === false) {
    result.enabled = false
    return done()
  }

  if (!withinWritingHours(now)) {
    skip("outside_hours")
    return done()
  }

  // --- Candidates: customers whose message is old enough to be unanswered ---
  const from = new Date(now.getTime() - MAX_AGE_HOURS * 3_600_000).toISOString()
  const to = new Date(now.getTime() - MIN_AGE_MINUTES * 60_000).toISOString()
  const { data: inbound, error } = await supabase
    .from("crm_interactions")
    .select("contact_id, type")
    .eq("direction", "inbound")
    .in("type", [TYPE, ...OTHER_TYPES])
    .gte("occurred_at", from)
    .lte("occurred_at", to)
    // Newest first: the opposite of the follow-up job, and on purpose. An owed
    // answer is newest-first work — if the cap cuts rows, the ones to lose are
    // the oldest, whose 24 hours are closing anyway.
    .order("occurred_at", { ascending: false })
    .limit(CANDIDATE_LIMIT)
  if (error) {
    console.error("[OwedReplies] Candidate query failed:", error)
    return result
  }

  const seen = new Set<string>()
  const whatsAppIds: string[] = []
  for (const row of inbound ?? []) {
    const id = row.contact_id as string
    const type = row.type as string
    if (!id || seen.has(`${id}:${type}`)) continue
    seen.add(`${id}:${type}`)
    if (type === TYPE) whatsAppIds.push(id)
    else skip("channel_not_supported")
  }
  if (whatsAppIds.length === 0) return done()

  const contacts: CandidateContact[] = []
  for (let i = 0; i < whatsAppIds.length; i += IDS_PER_QUERY) {
    const { data, error: lookupError } = await supabase
      .from("crm_contacts")
      .select("id, whatsapp_phone, ai_paused_at")
      .in("id", whatsAppIds.slice(i, i + IDS_PER_QUERY))
    if (lookupError) {
      console.error("[OwedReplies] Contact lookup failed:", lookupError)
      return result
    }
    contacts.push(...((data ?? []) as CandidateContact[]))
  }
  // Read now, before shouldAIReply clears an expired pause: a pause newer than
  // the customer's message is the only trace of a person who acted after them.
  const pausedAt = new Map(contacts.map((c) => [c.id, c.ai_paused_at ?? null]))

  // One candidate per phone: a customer saved twice would otherwise be
  // answered twice. (Duplicates should no longer exist, but losing this guard
  // would mean two replies, so it stays.)
  let groupOf: Map<string, string>
  try {
    groupOf = await samePhoneGroups(supabase, contacts)
  } catch (e) {
    console.error("[OwedReplies] Phone grouping failed:", e)
    return result
  }
  const idsOfGroup = new Map<string, string[]>()
  groupOf.forEach((key, id) => idsOfGroup.set(key, [...(idsOfGroup.get(key) ?? []), id]))

  const candidates: string[][] = []
  const seenPhones = new Set<string>()
  for (const id of whatsAppIds) {
    const key = groupOf.get(id) ?? `id:${id}`
    if (seenPhones.has(key)) continue
    seenPhones.add(key)
    const others = (idsOfGroup.get(key) ?? []).filter((other) => other !== id)
    candidates.push([id, ...others])
  }
  result.considered = candidates.length

  const startedAt = Date.now()

  /**
   * Mark the customer's message as taken care of, atomically.
   *
   * The filter is the point: PostgREST turns it into
   * `where channel_metadata->>'owed_reply' is null`, which Postgres re-tests
   * against the committed row under READ COMMITTED, so of two runs reaching
   * the same message exactly one gets a row back. Spelled `->>` rather than
   * `->` on purpose: it reads the same way in the test double, which only
   * understands `->>`.
   *
   * Returns false when someone else got there first, or when the stamp could
   * not be written at all — not answering twice matters more than answering.
   */
  async function claim(
    messageId: string,
    contactIds: string[],
    outcome: string
  ): Promise<boolean> {
    const { data: row, error: readError } = await supabase
      .from("crm_interactions")
      .select("channel_metadata")
      .eq("channel_message_id", messageId)
      .in("contact_id", contactIds)
      .maybeSingle()
    if (readError || !row) {
      console.error("[OwedReplies] Claim lookup failed:", messageId, readError)
      return false
    }
    const current =
      row.channel_metadata && typeof row.channel_metadata === "object"
        ? (row.channel_metadata as Record<string, unknown>)
        : {}
    // Filtered on channel_message_id, which is the unique index, rather than
    // on the row's id: the update then cannot touch a second row even if the
    // read above returned something unexpected.
    const { data: claimed, error: claimError } = await supabase
      .from("crm_interactions")
      .update({
        channel_metadata: {
          ...current,
          owed_reply: { at: new Date().toISOString(), outcome },
        },
      })
      .eq("channel_message_id", messageId)
      .is("channel_metadata->>owed_reply", null)
      .select("channel_message_id")
    if (claimError) {
      console.error("[OwedReplies] Claim failed:", messageId, claimError)
      return false
    }
    return (claimed ?? []).length > 0
  }

  /** Ping an operator about a chat the bot will not answer itself. */
  async function pingOperator(params: {
    contactId: string
    contactName: string
    phone: string
    reason: string
    customerMessage: string
  }): Promise<void> {
    await deps
      .advisorAlert({
        supabase,
        contactId: params.contactId,
        contactName: params.contactName,
        channel: "whatsapp",
        customerPhone: params.phone,
        reason: params.reason,
        customerMessage: params.customerMessage,
      })
      .catch((e) => console.error("[OwedReplies] Alert failed:", e))
    result.alerted++
  }

  function nameOf(contact: { first_name?: unknown; last_name?: unknown } | null): string {
    return (
      [contact?.first_name, contact?.last_name].filter(Boolean).join(" ").trim() || "Cliente"
    )
  }

  /**
   * A refusal that still owes someone a nudge (the asesor's voice note). The
   * claim comes first, so the operator is pinged once and not on every run.
   */
  async function refuseAndAlert(
    contactId: string,
    contactIds: string[],
    rows: ThreadRow[],
    reason: string,
    outcome: string
  ): Promise<void> {
    const messageId = rows.find((r) => r.direction === "inbound")?.channel_message_id
    if (!messageId) return
    const { data: contact } = await supabase
      .from("crm_contacts")
      .select("first_name, last_name, whatsapp_phone, status")
      .eq("id", contactId)
      .maybeSingle()
    const phone = contact?.whatsapp_phone as string | undefined
    if (!phone || contact?.status === "do_not_contact") return
    if (await deps.isOperator(phone)) return
    if (!(await claim(messageId, contactIds, outcome))) return
    await pingOperator({
      contactId,
      contactName: nameOf(contact),
      phone,
      reason: `${reason} ${crmContactUrl(contactId)}`,
      customerMessage: reason,
    })
  }

  async function handle(contactIds: string[]) {
    // The conversation across every copy of the customer.
    const { data: thread, error: threadError } = await supabase
      .from("crm_interactions")
      .select(`${HISTORY_COLUMNS}, occurred_at, team_member_id, contact_id`)
      .in("contact_id", contactIds)
      .eq("type", TYPE)
      .order("occurred_at", { ascending: false })
      .limit(12)
    if (threadError) return skip("db_error")

    const rows = ((thread ?? []) as unknown as ThreadRow[]).map((row) => ({
      ...row,
      contactPausedAt: row.contact_id ? (pausedAt.get(row.contact_id) ?? null) : null,
    }))
    const decision = decideOwedReply(rows, now)
    if (!decision.send) {
      skip(decision.reason)
      if (decision.alert && decision.contactId) {
        await refuseAndAlert(
          decision.contactId,
          contactIds,
          rows,
          decision.alert,
          decision.reason
        )
      }
      return
    }

    const { messageId, contactId } = decision

    // --- Everything the bot obeys when it answers normally ---
    // The pause on every copy: one switched off is a person looking after
    // this customer. (This call is also what finally clears a pause that
    // expired hours ago, which is why pausedAt was read before it.)
    for (const id of contactIds) {
      const gate = await shouldAIReply(supabase, id)
      if (!gate.ok) return skip(gate.reason ?? "ai_paused")
    }

    const { data: blocked, error: statusError } = await supabase
      .from("crm_contacts")
      .select("id")
      .in("id", contactIds)
      .eq("status", "do_not_contact")
      .limit(1)
    if (statusError) return skip("db_error")
    if (blocked && blocked.length > 0) return skip("do_not_contact")

    const { data: contact } = await supabase
      .from("crm_contacts")
      .select("first_name, last_name, whatsapp_phone")
      .eq("id", contactId)
      .maybeSingle()
    const phone = contact?.whatsapp_phone as string | undefined
    if (!phone) return skip("no_recipient")
    if (await deps.isOperator(phone)) return skip("operator")
    const contactName = nameOf(contact)

    // Answer on the number the customer is writing to; the other one has no
    // window with them, so its message would be accepted and never delivered.
    const route = await routeForContactIds(supabase, contactIds, now)
    if (!route.windowOpen) return skip("window_closed")

    const newest = rows.find((r) => r.channel_message_id === messageId)
    const promptText = newest
      ? buildAIInput({
          text: newest.body,
          caption: newest.media_caption,
          transcription: newest.transcription,
          visionCaption: newest.vision_caption,
          mediaType: newest.media_type,
        })
      : null
    if (!promptText) return skip("nothing_to_answer")

    const draft = await deps.write(
      LATE_ANSWER_INSTRUCTION + promptText,
      toConversationHistory(rows, messageId)
    )
    // A failed AI call is NOT claimed: the customer is still owed an answer,
    // so the next run tries again.
    if (!draft) return skip("ai_failed")

    // --- Claim it, so two runs never answer the same message ---
    if (!(await claim(messageId, contactIds, "answering"))) return skip("already_claimed")

    if (draft.includes(NO_FOLLOWUP)) return skip("nothing_to_add")

    // [CITA: ...] is refused outright: booking from a cron would re-check and
    // insert a slot the customer chose hours ago, and if it were gone they
    // would get "ese horario ya se ocupo" with no question in front of it. A
    // reply carrying the marker reads as confirming an appointment that does
    // not exist, so none of it is sent and a person is told.
    const booking = extractBookingRequest(draft)
    if (booking.request || booking.malformed) {
      await pingOperator({
        contactId,
        contactName,
        phone,
        reason: `Quiere agendar y nadie le ha respondido. ${crmContactUrl(contactId)}`,
        customerMessage: decision.customerText,
      })
      return skip("wants_appointment")
    }

    // [ASESOR: ...] is honoured exactly as in a live reply: the marker is
    // stripped, the rest is a real answer and goes out, and an operator is
    // pinged (they can answer by replying to that ping in WhatsApp).
    const advisor = extractAdvisorRequest(draft)
    if (advisor.reason) {
      await pingOperator({
        contactId,
        contactName,
        phone,
        reason: advisor.reason,
        customerMessage: decision.customerText,
      })
    }

    const { text: rawReply, productName } = extractPhotoRequest(advisor.text)
    const replyText = formatReplyForChannel(rawReply, "whatsapp")
    const photo = productName ? await deps.photo(productName) : null
    const text = replyText || (photo ? `Te comparto la foto de la ${photo.name} 👇` : "")
    if (!text) return skip("empty")

    // --- Last look: the webhook's own guard, for the same reason ---
    // Writing the reply takes seconds. In that time the customer may have
    // written again (their new message wakes the live bot, which answers
    // properly) or a person may at last have picked the chat up.
    const lastLook = await replyStillWanted(supabase, contactId, TYPE, messageId, { phone })
    if (!lastLook.ok) return skip(lastLook.reason ?? "dropped")

    const sent = await deps.send(supabase, {
      contactId,
      contactName,
      phone,
      text,
      photo,
      answering: messageId,
      provider: route.provider,
    })
    // sendBotReply has already alerted an operator if the channel is broken.
    if (!sent.ok) return skip("send_failed")

    result.sent++
    console.log(`[OwedReplies] Answered ${contactId} (${messageId})`)
  }

  for (let i = 0; i < candidates.length; i += CONCURRENCY) {
    if (result.sent >= MAX_PER_RUN) {
      skip("run_limit")
      break
    }
    if (Date.now() - startedAt > TIME_BUDGET_MS) {
      skip("time_budget")
      break
    }
    await Promise.all(
      candidates.slice(i, i + CONCURRENCY).map((ids) =>
        handle(ids).catch((e) => {
          console.error("[OwedReplies] Failed for", ids[0], e)
          skip("error")
        })
      )
    )
  }

  return done()
}
