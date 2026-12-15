// ---------------------------------------------------------------------------
// Tests for a message Telnyx accepted and then did not deliver (14-dic-2026:
// the bot's first answer to two new customers from an ad never arrived, and
// nobody knew). Each failed send is recorded under its own Telnyx id, a
// temporary failure is resent once if the conversation has not moved on, and
// otherwise a person is told.
//
// The two SQL functions that write the record are imitated by
// lib/test-support/delivery-rpc.ts. Time is a fake clock: a pause moves it
// forward (and also waits ms/1000 for real, so that two runs pausing at the
// same time wake up in the order of their pauses), and so does every query
// (QUERY_MS), as in production, where the time they take comes out of what
// is left for the pause.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  ALERT_CEILING,
  ALERT_WINDOW_MS,
  AlertCeiling,
  LOOKUP_WAITS_MS,
  MIN_RESEND_DELAY_MS,
  PHOTO_EXTRA_DELAY_MS,
  RESEND_DELAY_MS,
  UNDELIVERED_ALERT,
  manyCustomersKind,
  recordDeliveryFailure,
  type DeliveryDeps,
  type SendFailedEvent,
} from "@/lib/whatsapp/delivery-failure"
import { deliveryStatusLabels } from "@/lib/whatsapp/delivery-status"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"
import { stubClient } from "@/lib/test-support/client-stubs"
import { deliveryRpc } from "@/lib/test-support/delivery-rpc"

// Made-up customer of the 305, new from an ad; made-up texts and ids.
const PHONE = "+573001110021"
const CONTACT = "contact-ad"
const BASE = Date.now()
const secondsAgo = (s: number) => new Date(BASE - s * 1000).toISOString()

const REPLY = "La Oiz H30 está en $12.900.000, con envío gratis. ¿Cuánto mides? Te mando una foto 👇"
const PHOTO = "https://example.test/oiz-h30.jpg"

const TITLES: Record<string, string> = {
  "40015": "Blocked as spam - internal",
  "40008": "Undeliverable",
  "20100": "Insufficient Funds",
}

function customerMessage(at: string, id: string, body = "Valor"): Row {
  return {
    contact_id: CONTACT,
    type: "whatsapp_message",
    direction: "inbound",
    body,
    channel_message_id: id,
    channel_metadata: { provider: "telnyx" },
    occurred_at: at,
  }
}

/** The bot's answer to "Valor": text plus product photo, both through Telnyx. */
function botReply(meta: Row = {}): Row {
  return {
    id: "reply-1",
    contact_id: CONTACT,
    type: "whatsapp_message",
    direction: "outbound",
    body: REPLY,
    media_url: PHOTO,
    media_type: "image",
    channel_metadata: {
      ai_generated: true,
      answering: "wamid.valor",
      product_photo: "Oiz H30",
      provider: "telnyx",
      telnyx_ids: ["tx-text", "tx-photo"],
      telnyx_photo_id: "tx-photo",
      ...meta,
    },
    occurred_at: secondsAgo(2),
  }
}

function failure(code: string, telnyxId = "tx-text"): SendFailedEvent {
  return {
    kind: "send_failed",
    telnyxId,
    recipient: PHONE,
    status: "delivery_failed",
    code,
    title: TITLES[code] ?? "",
    detail: "",
  }
}

/** What one query (a `from` or an `rpc`) takes on the fake clock. */
const QUERY_MS = 50

function harness(opts: { withReply?: boolean; replyMeta?: Row; withRpc?: boolean } = {}) {
  const db = new FakeSupabase({
    crm_app_settings: [],
    crm_contacts: [
      { id: CONTACT, first_name: "Andrés", whatsapp_phone: PHONE, ai_enabled: true, ai_paused_at: null },
    ],
    crm_interactions: [
      customerMessage(secondsAgo(36), "wamid.saludo", "Hola, vi el anuncio"),
      customerMessage(secondsAgo(30), "wamid.valor"),
      ...(opts.withReply === false ? [] : [botReply(opts.replyMeta)]),
    ],
  })
  const stub = stubClient(db, {
    rpc: opts.withRpc === false ? {} : deliveryRpc(db),
  })
  const rpcCalls = stub.rpcCalls
  let clock = Date.now()
  const client = new Proxy(stub.client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if ((prop === "from" || prop === "rpc") && typeof value === "function") {
        return (...args: unknown[]) => {
          clock += QUERY_MS
          return value.apply(target, args)
        }
      }
      return value
    },
  })
  const sends: { kind: string; to: string; content: string; provider?: string }[] = []
  const alerts: { kind: string; detail: string; subject?: string }[] = []
  let alertGate: (kind: string, subject?: string) => boolean = () => true
  const sleeps: number[] = []
  let onSleep: (n: number, wakeAt: number) => void = () => {}
  const deps: DeliveryDeps = {
    sleep: async (ms) => {
      sleeps.push(ms)
      const wakeAt = clock + ms
      onSleep(sleeps.length, wakeAt)
      await new Promise((resolve) => setTimeout(resolve, ms / 1000))
      clock = Math.max(clock, wakeAt)
    },
    sendText: async (to, text, options) => {
      sends.push({ kind: "text", to, content: text, provider: options?.provider })
      return { ok: true, messageId: `tx-resend-${sends.length}` }
    },
    sendMedia: async (to, kind, link, _caption, _filename, options) => {
      sends.push({ kind, to, content: link, provider: options?.provider })
      return { ok: true, messageId: `tx-resend-${sends.length}` }
    },
    alert: async (kind, detail, o) => {
      // notify-admin's own debounce and cap: a held alert is not sent.
      if (!alertGate(kind, o?.subject)) return false
      alerts.push({ kind, detail, subject: o?.subject })
      return true
    },
    now: () => new Date(clock),
    ceiling: new AlertCeiling(),
  }
  const reply = () => db.table("crm_interactions").find((r) => r.id === "reply-1")!
  const whenSleeping = (fn: (n: number, wakeAt: number) => void) => {
    onSleep = fn
  }
  const record = (event: SendFailedEvent, options = {}) =>
    recordDeliveryFailure(client, event, deps, options)
  const advance = (ms: number) => {
    clock += ms
  }
  return {
    db,
    client,
    rpcCalls,
    deps,
    sends,
    alerts,
    sleeps,
    reply,
    whenSleeping,
    record,
    advance,
    time: () => clock,
    /** Stand in for notify-admin's debounce and cap (default: every alert sent). */
    gateAlerts: (gate: (kind: string, subject?: string) => boolean) => {
      alertGate = gate
    },
  }
}

/** notify-admin's rules in small: one alert per key, `cap` per-customer alerts per kind. */
function notifyAdminGate(cap: number) {
  const perKind = new Map<string, number>()
  const sent = new Set<string>()
  return (kind: string, subject?: string) => {
    const key = subject ? `${kind}|${subject}` : kind
    if (sent.has(key)) return false
    if (subject) {
      const n = perKind.get(kind) ?? 0
      if (n >= cap) return false
      perKind.set(kind, n + 1)
    }
    sent.add(key)
    return true
  }
}

/** Another customer of the 305 with a bot reply sent through Telnyx as `tx-<n>`. */
function addCustomer(h: ReturnType<typeof harness>, n: number) {
  h.db.table("crm_contacts").push({
    id: `contact-${n}`,
    first_name: `Cliente ${n}`,
    whatsapp_phone: `+5730011100${String(n).padStart(2, "0")}`,
    ai_enabled: true,
    ai_paused_at: null,
  })
  h.db.table("crm_interactions").push({
    ...botReply(),
    id: `reply-of-${n}`,
    contact_id: `contact-${n}`,
    channel_metadata: { ai_generated: true, answering: `wamid.${n}`, provider: "telnyx", telnyx_ids: [`tx-${n}`] },
  })
}

test("Telnyx's spam filter (40015) on the bot's reply: recorded, not resent, a person told", async () => {
  const h = harness()

  const outcome = await h.record(failure("40015"))

  assert.equal(outcome, "alerted")
  const entry = h.reply().channel_metadata.delivery["tx-text"]
  assert.equal(entry.code, "40015")
  assert.equal(entry.part, "message")
  assert.equal(h.sends.length, 0)
  assert.deepEqual(h.sleeps, [], "no waiting: the same text would be blocked again")
  assert.equal(h.alerts.length, 1)
  assert.equal(h.alerts[0].kind, UNDELIVERED_ALERT)
  assert.equal(h.alerts[0].subject, CONTACT, "debounced per customer, not per kind")
  assert.match(h.alerts[0].detail, /^La respuesta del bot no le llegó a Andrés \(.*\/contacts\/contact-ad\)/)
  assert.match(h.alerts[0].detail, /filtro de spam \(40015/)
  assert.match(h.alerts[0].detail, /Escríbele desde el celular/)
  // The rest of channel_metadata is still there.
  assert.equal(h.reply().channel_metadata.answering, "wamid.valor")
})

test("two customers blocked in a row: each one gets their own alert", async () => {
  const h = harness()
  h.db.table("crm_contacts").push({
    id: "contact-2",
    first_name: "Laura",
    whatsapp_phone: "+573001110022",
    ai_enabled: true,
    ai_paused_at: null,
  })
  h.db.table("crm_interactions").push({
    ...botReply(),
    id: "reply-2",
    contact_id: "contact-2",
    channel_metadata: { ai_generated: true, provider: "telnyx", telnyx_ids: ["tx-other"] },
  })

  await h.record(failure("40015"))
  await h.record(failure("40015", "tx-other"))

  assert.deepEqual(
    h.alerts.map((a) => a.subject),
    [CONTACT, "contact-2"]
  )
})

test("the report arrives before the row is saved: found on a second look", async () => {
  const h = harness({ withReply: false })
  h.whenSleeping((n) => {
    if (n === 1) h.db.table("crm_interactions").push(botReply())
  })

  const outcome = await h.record(failure("40015"))

  assert.equal(outcome, "alerted")
  assert.deepEqual(h.sleeps, [LOOKUP_WAITS_MS[0]])
  assert.equal(h.reply().channel_metadata.delivery["tx-text"].code, "40015")
})

test("the product photo took 15 s to send, so the reply was saved 16 s after the text's report: still found", async () => {
  // sendBotReply saves the row after the photo's send, which may take up to
  // 15 s; the text's report can arrive a second after the text went out.
  const slowPhoto = () => {
    const h = harness({ withReply: false })
    const savedAt = h.time() + 16_000
    h.whenSleeping((_n, wakeAt) => {
      const rows = h.db.table("crm_interactions")
      if (wakeAt >= savedAt && !rows.some((r) => r.id === "reply-1")) rows.push(botReply())
    })
    return h
  }

  const blocked = slowPhoto()
  assert.equal(await blocked.record(failure("40015")), "alerted")
  assert.equal(
    blocked.reply().channel_metadata.delivery["tx-text"].code,
    "40015",
    "marked: red in the inbox, and the bot knows the price did not arrive"
  )
  assert.match(blocked.alerts[0].detail, /^La respuesta del bot no le llegó a Andrés/)

  // A temporary failure found that late: no time left for the pause, a person is told.
  const outage = slowPhoto()
  assert.equal(await outage.record(failure("40008")), "alerted")
  assert.equal(outage.sends.length, 0)
  assert.equal(outage.reply().channel_metadata.delivery["tx-text"].code, "40008")
  assert.match(outage.alerts[0].detail, /no quedó tiempo para reenviarlo/)
})

test("many customers at once (an outage, a spam-filter wave): a few alerts, then one summary", async () => {
  const h = harness()
  const total = ALERT_CEILING + 3
  for (let n = 1; n <= total; n++) addCustomer(h, n)

  const outcomes: string[] = []
  for (let n = 1; n <= total; n++) outcomes.push(await h.record(failure("40015", `tx-${n}`)))

  assert.deepEqual(outcomes, [
    ...Array(ALERT_CEILING).fill("alerted"),
    ...Array(3).fill("summarized"),
  ])
  assert.equal(h.alerts.length, ALERT_CEILING + 1, "one by one up to the ceiling, then one summary")
  assert.deepEqual(
    h.alerts.slice(0, ALERT_CEILING).map((a) => a.subject),
    Array.from({ length: ALERT_CEILING }, (_, i) => `contact-${i + 1}`)
  )
  const summary = h.alerts[ALERT_CEILING]
  assert.equal(summary.kind, manyCustomersKind(UNDELIVERED_ALERT))
  assert.equal(summary.subject, undefined, "debounced as one alert, not per customer")
  assert.match(summary.detail, /varios clientes/)
  assert.match(summary.detail, new RegExp(`El último: La respuesta del bot no le llegó a Cliente ${ALERT_CEILING + 1} `))
  assert.match(summary.detail, /en la bandeja/)
  // Every message is still marked, alerted one by one or not.
  for (let n = 1; n <= total; n++) {
    const row = h.db.table("crm_interactions").find((r) => r.id === `reply-of-${n}`)!
    assert.equal(row.channel_metadata.delivery[`tx-${n}`].code, "40015")
  }

  // One of the customers already told about, again (another part): still told.
  h.db.table("crm_interactions").find((r) => r.id === "reply-of-1")!.channel_metadata.telnyx_ids.push("tx-1b")
  assert.equal(await h.record(failure("40015", "tx-1b")), "alerted")

  // Ten minutes later, a new customer is told about one by one again.
  h.advance(ALERT_WINDOW_MS)
  addCustomer(h, 99)
  assert.equal(await h.record(failure("40015", "tx-99")), "alerted")
  assert.equal(h.alerts[h.alerts.length - 1].subject, "contact-99")
})

test("after the summary, a failure the inbox does not show in red is still told", async () => {
  // The summary sends the operator to the inbox; these are not there.
  const h = harness()
  for (let n = 1; n <= ALERT_CEILING + 1; n++) addCustomer(h, n)
  for (let n = 1; n <= ALERT_CEILING + 1; n++) await h.record(failure("40015", `tx-${n}`))
  const told = h.alerts.length

  // No row has that id.
  assert.equal(await h.record(failure("40015", "tx-unknown")), "not_found")
  assert.equal(h.alerts.length, told + 1)
  assert.match(h.alerts[told].detail, /no se encontró en la conversación/)

  // The mark could not be written (the SQL function missing).
  const u = harness({ withRpc: false })
  for (let n = 0; n <= ALERT_CEILING; n++) {
    u.deps.ceiling.claim(UNDELIVERED_ALERT, `other-${n}`, u.time())
  }
  assert.equal(await u.record(failure("40015")), "alerted")
  assert.equal(u.alerts.length, 1)
  assert.equal(u.alerts[0].subject, CONTACT)

  // A marked one in the same silence stays quiet.
  addCustomer(h, 50)
  assert.equal(await h.record(failure("40015", "tx-50")), "summarized")
  assert.equal(h.alerts.length, told + 1)
})

test("an alert notify-admin holds back becomes the summary, never silence", async () => {
  // Not marked (the mark could not be written): no ceiling, but notify-admin's
  // cap still stops one-by-one alerts. Past it, the summary goes out, once.
  const u = harness({ withRpc: false })
  u.gateAlerts(notifyAdminGate(2))
  for (let n = 1; n <= 4; n++) addCustomer(u, n)
  const unmarked: string[] = []
  for (let n = 1; n <= 4; n++) unmarked.push(await u.record(failure("40015", `tx-${n}`)))
  assert.deepEqual(unmarked, ["alerted", "alerted", "summarized", "summarized"])
  assert.deepEqual(
    u.alerts.map((a) => a.kind),
    [UNDELIVERED_ALERT, UNDELIVERED_ALERT, manyCustomersKind(UNDELIVERED_ALERT)]
  )
  assert.match(u.alerts[2].detail, /Cliente 3/)
  assert.match(u.alerts[2].detail, /revisa los chats de WhatsApp en el celular/)

  // Marked: a customer the ceiling would count as told but notify-admin held
  // back is not left out; the summary goes out and one by one stops.
  const h = harness()
  h.gateAlerts(notifyAdminGate(1))
  for (let n = 1; n <= 3; n++) addCustomer(h, n)
  const marked: string[] = []
  for (let n = 1; n <= 3; n++) marked.push(await h.record(failure("40015", `tx-${n}`)))
  assert.deepEqual(marked, ["alerted", "summarized", "summarized"])
  assert.deepEqual(
    h.alerts.map((a) => a.subject ?? a.kind),
    ["contact-1", manyCustomersKind(UNDELIVERED_ALERT)]
  )
  assert.match(h.alerts[1].detail, /Cliente 2/)
})

test("WhatsApp's 40008: resent once after a pause, and never a third time", async () => {
  const h = harness()

  const outcome = await h.record(failure("40008"))

  assert.equal(outcome, "resent")
  assert.deepEqual(h.sleeps, [RESEND_DELAY_MS])
  assert.deepEqual(h.sends, [{ kind: "text", to: PHONE, content: REPLY, provider: "telnyx" }])
  assert.equal(h.alerts.length, 0)
  const meta = h.reply().channel_metadata
  assert.equal(meta.delivery["tx-text"].resent.telnyx_id, "tx-resend-1")
  assert.deepEqual(meta.telnyx_ids, ["tx-text", "tx-photo", "tx-resend-1"])
  assert.deepEqual(deliveryStatusLabels(meta), [
    { tone: "resent", text: "Reenviado tras una falla de entrega (40008)" },
  ])

  // The resend fails too: no third try, and a person is told.
  const again = await h.record(failure("40008", "tx-resend-1"))
  assert.equal(again, "alerted")
  assert.equal(h.sends.length, 1)
  assert.equal(h.reply().channel_metadata.delivery["tx-resend-1"].resend_of, "tx-text")
  assert.equal(h.alerts.length, 1)
  assert.match(h.alerts[0].detail, /ya se había reenviado una vez/)
  assert.equal(deliveryStatusLabels(h.reply().channel_metadata)[0].tone, "failed")
})

test("the original's report again AFTER the resend: ignored, still shown as resent", async () => {
  // Telnyx repeats a webhook it thinks was not acknowledged, and both
  // message.sent and message.finalized can carry the same failure.
  const h = harness()
  assert.equal(await h.record(failure("40008")), "resent")

  const late = await h.record(failure("40008"))

  assert.equal(late, "duplicate")
  assert.equal(h.sends.length, 1, "not resent a second time")
  assert.equal(h.alerts.length, 0, "no false alert")
  assert.deepEqual(deliveryStatusLabels(h.reply().channel_metadata), [
    { tone: "resent", text: "Reenviado tras una falla de entrega (40008)" },
  ])
})

test("only the photo failed (40008): the photo is resent, not the text", async () => {
  const h = harness()

  const outcome = await h.record(failure("40008", "tx-photo"))

  assert.equal(outcome, "resent")
  // Longer than the text's pause (so the text goes first when both failed);
  // the queries before it come out of its extra.
  assert.equal(h.sleeps.length, 1)
  assert.ok(h.sleeps[0] > RESEND_DELAY_MS, String(h.sleeps[0]))
  assert.ok(h.sleeps[0] <= RESEND_DELAY_MS + PHOTO_EXTRA_DELAY_MS, String(h.sleeps[0]))
  assert.deepEqual(h.sends, [{ kind: "image", to: PHONE, content: PHOTO, provider: "telnyx" }])
  assert.equal(h.reply().channel_metadata.delivery["tx-photo"].part, "photo")
  assert.equal(h.reply().channel_metadata.delivery["tx-photo"].resent.telnyx_id, "tx-resend-1")
})

test("text and photo fail at the same moment (short WhatsApp outage): both recorded, both resent, text first", async () => {
  const h = harness()

  const outcomes = await Promise.all([
    h.record(failure("40008", "tx-text")),
    h.record(failure("40008", "tx-photo")),
  ])

  assert.deepEqual(outcomes, ["resent", "resent"])
  assert.deepEqual(
    h.sends.map((s) => s.kind),
    ["text", "image"],
    "the price goes before the photo, as the first time"
  )
  const meta = h.reply().channel_metadata
  assert.ok(meta.delivery["tx-text"].resent, "the text's record survived the photo's")
  assert.ok(meta.delivery["tx-photo"].resent, "the photo's record survived the text's")
  assert.deepEqual([...meta.telnyx_ids].sort(), ["tx-photo", "tx-resend-1", "tx-resend-2", "tx-text"])
  assert.deepEqual(
    deliveryStatusLabels(meta).map((l) => l.text),
    ["Reenviado tras una falla de entrega (40008)", "Foto reenviada tras una falla de entrega (40008)"]
  )
  assert.equal(h.alerts.length, 0)
})

test("text and photo blocked (40015), the text's report first: one alert, about the customer", async () => {
  const h = harness()

  const text = await h.record(failure("40015", "tx-text"))
  const photo = await h.record(failure("40015", "tx-photo"))

  assert.equal(text, "alerted")
  assert.equal(photo, "covered", "the text's alert already sends a person to this customer")
  assert.equal(h.alerts.length, 1)
  assert.match(h.alerts[0].detail, /^La respuesta del bot no le llegó a Andrés/)
  // Both still marked: the inbox shows both in red, the bot reads both as not received.
  assert.deepEqual(Object.keys(h.reply().channel_metadata.delivery).sort(), ["tx-photo", "tx-text"])
  assert.equal(deliveryStatusLabels(h.reply().channel_metadata).length, 2)
})

test("text and photo blocked (40015), the photo's report first: the text's alert still goes out", async () => {
  const h = harness()

  const photo = await h.record(failure("40015", "tx-photo"))
  const text = await h.record(failure("40015", "tx-text"))

  assert.deepEqual([photo, text], ["alerted", "alerted"])
  assert.deepEqual(
    h.alerts.map((a) => a.subject),
    [`${CONTACT}:foto`, CONTACT]
  )
  assert.match(h.alerts[1].detail, /^La respuesta del bot no le llegó/)
})

test("text and photo blocked at the same moment (40015): both marked, the text's alert never lost", async () => {
  const h = harness()

  await Promise.all([h.record(failure("40015", "tx-text")), h.record(failure("40015", "tx-photo"))])

  assert.deepEqual(Object.keys(h.reply().channel_metadata.delivery).sort(), ["tx-photo", "tx-text"])
  assert.ok(h.alerts.some((a) => /^La respuesta del bot no le llegó/.test(a.detail)))
  assert.ok(h.alerts.length <= 2)
})

test("the text resent (40008) and the photo blocked (40015): the photo's alert goes out", async () => {
  const h = harness()

  assert.equal(await h.record(failure("40008", "tx-text")), "resent")
  const photo = await h.record(failure("40015", "tx-photo"))

  assert.equal(photo, "alerted", "nothing else tells a person the photo did not arrive")
  assert.equal(h.alerts[0].subject, `${CONTACT}:foto`)
})

test("the same report twice at the same moment: recorded once, one alert", async () => {
  const h = harness()

  const outcomes = await Promise.all([h.record(failure("40015")), h.record(failure("40015"))])

  assert.deepEqual([...outcomes].sort(), ["alerted", "duplicate"])
  assert.equal(h.alerts.length, 1)
})

test("40008, and the customer wrote again after it was marked: left to the bot", async () => {
  const h = harness()
  h.whenSleeping((_n, wakeAt) => {
    h.db
      .table("crm_interactions")
      .push(customerMessage(new Date(wakeAt - 5_000).toISOString(), "wamid.precio", "Precio"))
  })

  const outcome = await h.record(failure("40008"))

  assert.equal(outcome, "left_to_bot")
  assert.equal(h.sends.length, 0)
  assert.equal(h.alerts.length, 0)
  // What the bot's answer to "Precio" reads: this one did not arrive.
  assert.equal(deliveryStatusLabels(h.reply().channel_metadata)[0].tone, "failed")
})

test("40008, and the customer wrote again BEFORE it was known: the bot did not know, a person is told", async () => {
  const h = harness()
  // Between the bot's send and Telnyx's report: the bot's run for this
  // message read the history before there was anything to read.
  h.db.table("crm_interactions").push(customerMessage(secondsAgo(1), "wamid.precio", "Precio"))

  const outcome = await h.record(failure("40008"))

  assert.equal(outcome, "alerted")
  assert.equal(h.sends.length, 0)
  assert.match(h.alerts[0].detail, /volvió a escribir antes de saberse la falla/)
})

test("40008, the customer wrote again, but the bot is switched off: a person is told", async () => {
  const h = harness()
  h.whenSleeping((_n, wakeAt) => {
    h.db
      .table("crm_interactions")
      .push(customerMessage(new Date(wakeAt - 5_000).toISOString(), "wamid.precio", "Precio"))
    const contact = h.db.table("crm_contacts")[0]
    contact.ai_enabled = false
    contact.ai_paused_at = null
  })

  const outcome = await h.record(failure("40008"))

  assert.equal(outcome, "alerted")
  assert.equal(h.sends.length, 0)
  assert.match(h.alerts[0].detail, /el bot está pausado o apagado/)
})

test("40008, but a person answered from the shop phone meanwhile: not resent, a person told", async () => {
  const h = harness()
  h.whenSleeping(() => {
    const contact = h.db.table("crm_contacts")[0]
    contact.ai_enabled = false
    contact.ai_paused_at = new Date().toISOString()
  })

  const outcome = await h.record(failure("40008"))

  assert.equal(outcome, "alerted")
  assert.equal(h.sends.length, 0)
  assert.match(h.alerts[0].detail, /WhatsApp no lo entregó \(40008/)
})

test("a follow-up that failed while follow-ups were being switched off: not resent, nobody bothered", async () => {
  const h = harness({ replyMeta: { followup: true } })
  h.whenSleeping(() => {
    h.db.table("crm_app_settings").push({ key: "followup_messages_enabled", value: false })
  })

  const outcome = await h.record(failure("40008"))

  assert.equal(outcome, "not_wanted")
  assert.equal(h.sends.length, 0)
  assert.equal(h.alerts.length, 0)
  assert.equal(h.reply().channel_metadata.delivery["tx-text"].code, "40008", "still marked")

  // Already off when the report comes: no pause at all.
  const off = harness({ replyMeta: { followup: true } })
  off.db.table("crm_app_settings").push({ key: "followup_messages_enabled", value: false })
  assert.equal(await off.record(failure("40008")), "not_wanted")
  assert.deepEqual(off.sleeps, [])
})

test("a customer marked 'no contactar' who wrote: the bot's answer that failed is resent or a person told", async () => {
  // "No contactar" stops what the bot writes first, not its answers: the bot
  // does answer them, so that answer must not be lost in silence.
  const resent = harness()
  resent.db.table("crm_contacts")[0].status = "do_not_contact"
  assert.equal(await resent.record(failure("40008")), "resent")
  assert.deepEqual(resent.sends, [{ kind: "text", to: PHONE, content: REPLY, provider: "telnyx" }])

  const blocked = harness()
  blocked.db.table("crm_contacts")[0].status = "do_not_contact"
  assert.equal(await blocked.record(failure("40015")), "alerted")
  assert.match(blocked.alerts[0].detail, /^La respuesta del bot no le llegó a Andrés/)

  // Marked during the pause: the answer is still resent.
  const during = harness()
  during.whenSleeping(() => {
    during.db.table("crm_contacts")[0].status = "do_not_contact"
  })
  assert.equal(await during.record(failure("40008")), "resent")
})

test("a follow-up to a customer marked 'no contactar': marked only", async () => {
  for (const code of ["40008", "40015"]) {
    const h = harness({ replyMeta: { followup: true } })
    h.db.table("crm_contacts")[0].status = "do_not_contact"

    const outcome = await h.record(failure(code))

    assert.equal(outcome, "not_wanted", code)
    assert.equal(h.sends.length, 0)
    assert.equal(h.alerts.length, 0)
    assert.equal(h.reply().channel_metadata.delivery["tx-text"].code, code)
  }

  // Marked during the pause: the resend is called off.
  const h = harness({ replyMeta: { followup: true } })
  h.whenSleeping(() => {
    h.db.table("crm_contacts")[0].status = "do_not_contact"
  })
  assert.equal(await h.record(failure("40008")), "not_wanted")
  assert.equal(h.sends.length, 0)
})

test("time: the pause shrinks to what is left of the function, and below a minimum a person is told", async () => {
  // 55 s budget; the checks, the resend and a possible alert need 38 s of it.
  /** The row is saved while the `n`th lookup wait runs. */
  const foundAfterWait = (n: number) => {
    const h = harness({ withReply: false })
    h.whenSleeping((k) => {
      if (k === n) h.db.table("crm_interactions").push(botReply())
    })
    return h
  }

  // Found on the second look (~3 s in, like the 14-dic report): a ~14 s pause.
  const second = foundAfterWait(1)
  assert.equal(await second.record(failure("40008")), "resent")
  assert.equal(second.sleeps.length, 2)
  assert.ok(second.sleeps[1] > 13_000 && second.sleeps[1] < 14_000, String(second.sleeps[1]))

  // Third look (~6 s): still resent, after a shorter pause.
  const third = foundAfterWait(2)
  assert.equal(await third.record(failure("40008")), "resent")
  assert.ok(third.sleeps[2] > MIN_RESEND_DELAY_MS && third.sleeps[2] < 11_000, String(third.sleeps[2]))

  // Fourth look (~9 s): what is left, minus the queries so far, is under the
  // minimum pause. A person is told right away.
  const fourth = foundAfterWait(3)
  assert.equal(await fourth.record(failure("40008")), "alerted")
  assert.deepEqual(fourth.sleeps, LOOKUP_WAITS_MS.slice(0, 3))
  assert.equal(fourth.sends.length, 0)
  assert.match(fourth.alerts[0].detail, /no quedó tiempo para reenviarlo/)

  // The webhook says how long it has: 50 s left → a pause just under 12 s.
  const short = harness()
  assert.equal(await short.record(failure("40008"), { deadline: short.time() + 50_000 }), "resent")
  assert.equal(short.sleeps.length, 1)
  assert.ok(short.sleeps[0] > 11_000 && short.sleeps[0] <= 12_000, String(short.sleeps[0]))

  // Not enough for even the shortest pause: no resend, a person is told now.
  const none = harness()
  assert.equal(await none.record(failure("40008"), { deadline: none.time() + 40_000 }), "alerted")
  assert.deepEqual(none.sleeps, [])
  assert.equal(none.sends.length, 0)
  assert.match(none.alerts[0].detail, /no quedó tiempo para reenviarlo/)
})

test("without the SQL function (migration 010 missing): a person is told, nothing resent", async () => {
  const h = harness({ withRpc: false })

  const outcome = await h.record(failure("40008"))

  assert.equal(outcome, "alerted")
  assert.equal(h.sends.length, 0)
  assert.equal(h.alerts.length, 1)
  assert.equal(h.rpcCalls[0].fn, "crm_claim_delivery_failure")
})

test("a message typed in the CRM inbox is never resent: the team is told", async () => {
  const h = harness({ withReply: false })
  h.db.table("crm_interactions").push({
    id: "inbox-1",
    contact_id: CONTACT,
    type: "whatsapp_message",
    direction: "outbound",
    body: "Sí, la tenemos en talla M",
    team_member_id: "team-1",
    channel_metadata: { sent_by: "team-1", provider: "telnyx", telnyx_ids: ["tx-inbox"] },
    occurred_at: secondsAgo(1),
  })

  const outcome = await h.record(failure("40008", "tx-inbox"))

  assert.equal(outcome, "alerted")
  assert.equal(h.sends.length, 0)
  assert.match(h.alerts[0].detail, /^El mensaje que se mandó desde el CRM no le llegó a Andrés/)
})

test("no balance (20100): one alert for the channel, the message still marked", async () => {
  const h = harness()

  const outcome = await h.record(failure("20100"))

  assert.equal(outcome, "channel_alert")
  assert.equal(h.sends.length, 0)
  assert.match(h.alerts[0].kind, /saldo/)
  assert.equal(h.alerts[0].subject, undefined, "one alert for the channel, not per customer")
  assert.equal(h.reply().channel_metadata.delivery["tx-text"].code, "20100")
})

test("a report for a message the CRM cannot find: a person is still told", async () => {
  const h = harness({ withReply: false })

  const outcome = await h.record(failure("40015", "tx-unknown"))

  assert.equal(outcome, "not_found")
  assert.deepEqual(h.sleeps, LOOKUP_WAITS_MS)
  assert.equal(h.alerts.length, 1)
  assert.equal(h.alerts[0].subject, PHONE)
  assert.match(h.alerts[0].detail, /no se encontró en la conversación/)
})
