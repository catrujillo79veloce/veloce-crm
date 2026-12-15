// ---------------------------------------------------------------------------
// Which WhatsApp send errors deserve an alert.
//
// Most failed sends concern one customer (24 h window closed, a number
// without WhatsApp) and only need a log line. Some mean the channel itself is
// broken: every reply will fail until someone fixes a key, the balance or the
// configuration. Those must reach a person, or the bot goes quiet with
// nobody noticing.
//
// Meta and Telnyx use different code systems, so the transport decides how a
// code is read (Meta's 200 is a permissions error; for Telnyx it means
// nothing).
// ---------------------------------------------------------------------------

import type { WhatsAppProvider } from "@/lib/integrations/whatsapp"

export interface SendFailureAlert {
  /** Alert title. Alerts with the same title are debounced together. */
  kind: string
  /** What to do about it, in plain Spanish. */
  hint: string
  /**
   * The problem concerns one customer, not the channel: the alert must name
   * that customer and be debounced per customer, or one customer's alert
   * hides the next one's for ten minutes.
   */
  perCustomer?: boolean
}

const META_CHANNEL_BROKEN: SendFailureAlert = {
  kind: "Envío de WhatsApp fallando",
  hint: "Probablemente el token de Meta expiró — renuévalo en Business Manager.",
}

/** Telnyx error code → what it means for the shop. */
const TELNYX: Record<string, SendFailureAlert> = {}

function telnyx(codes: string[], alert: SendFailureAlert) {
  for (const code of codes) TELNYX[code] = alert
}

// Missing, wrong or revoked API key (also a bare 401/403 without a body).
telnyx(["10009", "10010", "20001", "20002", "20008", "http_401", "http_403"], {
  kind: "WhatsApp 305 (Telnyx): llave inválida",
  hint: "La llave de Telnyx (TELNYX_API_KEY) fue revocada o cambió. Hay que poner una válida en Vercel y volver a desplegar.",
})
telnyx(["missing_credentials"], {
  kind: "WhatsApp 305 (Telnyx): sin configurar",
  hint: "Faltan TELNYX_API_KEY o TELNYX_WHATSAPP_NUMBER en Vercel.",
})
// Money.
telnyx(["20100", "20012"], {
  kind: "WhatsApp 305 (Telnyx): sin saldo",
  hint: "La cuenta de Telnyx se quedó sin saldo o fue desactivada. Recarga saldo en el portal de Telnyx.",
})
telnyx(["20013"], {
  kind: "WhatsApp 305 (Telnyx): cuenta bloqueada",
  hint: "Telnyx bloqueó la cuenta. Hay que escribirle a soporte de Telnyx.",
})
telnyx(["40051"], {
  kind: "WhatsApp 305: problema de pago en Meta",
  hint: "Meta reporta un problema de pago o crédito en la cuenta de WhatsApp del 305. Revisa el medio de pago en Business Manager.",
})
// The number / messaging profile.
telnyx(["10004", "40305"], {
  kind: "WhatsApp 305 (Telnyx): número de envío no reconocido",
  hint: "Telnyx no acepta el 305 como remitente. Revisa que TELNYX_MESSAGING_PROFILE_ID esté en Vercel y que el 305 siga asignado al perfil \"Veloce CRM WhatsApp\".",
})
telnyx(["40312", "40314"], {
  kind: "WhatsApp 305 (Telnyx): mensajería desactivada",
  hint: "El perfil de mensajería o la mensajería de la cuenta de Telnyx está desactivada. Revísalo en el portal de Telnyx.",
})
telnyx(["40333"], {
  kind: "WhatsApp 305 (Telnyx): límite de gasto",
  hint: "El perfil de mensajería de Telnyx llegó a su límite de gasto diario. Súbelo en el portal de Telnyx.",
})
// One customer the bot cannot write to at all. Not a broken channel, but
// it means the CRM misread who wrote: a person has to answer from the phone.
telnyx(["40310"], {
  kind: "WhatsApp 305: destino rechazado",
  hint: "Telnyx rechazó el destinatario (40310): el CRM no tiene un número o identificador válido para ese cliente. Contéstale desde el celular.",
  perCustomer: true,
})
// Meta itself (not Telnyx) acting on the 305 for spam or quality.
telnyx(["40047"], {
  kind: "WhatsApp 305 restringido por spam (Meta)",
  hint: "Meta restringió el 305 por reportes de spam o baja calidad, y los mensajes del CRM no le llegan a los clientes. Revisa la calidad y las restricciones del número en WhatsApp Manager (Números de teléfono → el 305).",
})
telnyx(["40048"], {
  kind: "WhatsApp 305: tope de mensajes de Meta",
  hint: "Meta no entregó el mensaje por su tope de mensajes por cliente (40048). No lo reenvíes antes de 24 horas; si es urgente, escríbele desde el celular.",
  perCustomer: true,
})

/**
 * The alert to raise for a failed send, or null when a log line is enough
 * (per-customer problems, timeouts, unknown codes).
 */
export function sendFailureAlert(
  errorCode: number | string | undefined,
  provider: WhatsAppProvider
): SendFailureAlert | null {
  if (errorCode === undefined || errorCode === null || errorCode === "") {
    return null
  }
  if (provider === "meta") {
    return [190, 200, 463, 467].includes(Number(errorCode))
      ? META_CHANNEL_BROKEN
      : null
  }
  return TELNYX[String(errorCode)] ?? null
}
