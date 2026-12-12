// ---------------------------------------------------------------------------
// A small WhatsApp world for tests: one customer who just wrote to the shop
// number, and the app's automatic greeting already sent to other customers.
// Texts and numbers are made up.
// ---------------------------------------------------------------------------

import type { BusinessAppEcho } from "@/lib/integrations/telnyx"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"

/** Stand-in for the app's greeting / ad auto-reply (long, always identical). */
export const GREETING =
  "¡Hola! Gracias por escribirnos. Cuéntanos qué bicicleta o servicio te interesa y en un momento te ayudamos con gusto."
/** Stand-in for the away message. */
export const AWAY =
  "Gracias por tu mensaje. En este momento no podemos responder, te contestamos apenas abramos."

export const PHONE = "573000000001"
export const CONTACT = "contact-new"
/** When the customer's message left their phone (WhatsApp time). */
export const CUSTOMER_AT = Date.parse("2026-12-12T22:18:01Z")
export const CUSTOMER_MESSAGE_ID = "wamid.customer-1"

export const at = (secondsAfterCustomer: number) =>
  new Date(CUSTOMER_AT + secondsAfterCustomer * 1000).toISOString()

export function appEcho(text: string, secondsAfterCustomer: number, id = "1"): BusinessAppEcho {
  return {
    to: `+${PHONE}`,
    text,
    messageId: `wamid.echo-${id}`,
    occurredAt: at(secondsAfterCustomer),
  }
}

export function customerMessage(seconds = 0, id = CUSTOMER_MESSAGE_ID): Row {
  return {
    contact_id: CONTACT,
    type: "whatsapp_message",
    direction: "inbound",
    body: "Hola, info de la bici del anuncio",
    channel_message_id: id,
    occurred_at: at(seconds),
  }
}

/** The bot's answer to the customer, `seconds` after their message. */
export function botReply(seconds: number): Row {
  return {
    contact_id: CONTACT,
    type: "whatsapp_message",
    direction: "outbound",
    body: "¡Hola! Claro, te cuento de esa bici.",
    channel_metadata: { ai_generated: true },
    occurred_at: at(seconds),
  }
}

/** A conversation already going: customer 5 min ago, bot answer, new message now. */
export function runningConversation(): Row[] {
  return [customerMessage(-300, "wamid.customer-0"), botReply(-290), customerMessage()]
}

export function contact(overrides: Row = {}): Row {
  return {
    id: CONTACT,
    // Stored as normalizePhone leaves it.
    whatsapp_phone: `+${PHONE}`,
    ai_enabled: true,
    ai_paused_at: null,
    updated_at: at(1),
    ...overrides,
  }
}

/** The app already sent `text` to `customers` other people (it no longer matters). */
export function sentBefore(text: string, customers: number): Row[] {
  return Array.from({ length: customers }, (_, i) => ({
    contact_id: `contact-earlier-${i}`,
    type: "whatsapp_message",
    direction: "outbound",
    body: text,
    channel_message_id: `echo:earlier-${text.length}-${i}`,
    channel_metadata: { via: "whatsapp_business_app", provider: "telnyx" },
    occurred_at: "2026-12-11T23:00:00Z",
  }))
}

export function world(opts: {
  contacts?: Row[]
  interactions?: Row[]
} = {}): FakeSupabase {
  return new FakeSupabase({
    crm_app_settings: [],
    crm_contacts: opts.contacts ?? [contact()],
    crm_interactions: opts.interactions ?? [
      ...sentBefore(GREETING, 14),
      ...sentBefore(AWAY, 6),
      customerMessage(),
    ],
  })
}

/** Never waits; counts how often the code under test asked to. */
export function noWait(onWait?: (n: number) => void) {
  let calls = 0
  return async () => {
    calls += 1
    onWait?.(calls)
  }
}
