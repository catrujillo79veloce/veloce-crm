// ---------------------------------------------------------------------------
// Tests for how process-inbound sends and saves the bot's WhatsApp reply
// (sendBotReply), and that what it saves is what a later "not delivered"
// report from Telnyx needs to find the message and act on it.
//
// 14-dic-2026: two new customers from an ad never got the bot's first
// answer. Telnyx accepted both sends and reported later 40015 (its spam
// filter) for one and 40008 (WhatsApp) for the other. Nothing on the saved
// row tied it to Telnyx's report, so nobody knew.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { sendBotReply, type BotReplyDeps } from "@/lib/whatsapp/process-inbound"
import { AlertCeiling, recordDeliveryFailure, type DeliveryDeps } from "@/lib/whatsapp/delivery-failure"
import type { WhatsAppProvider } from "@/lib/integrations/whatsapp"
import { FakeSupabase, type Row } from "@/lib/test-support/fake-supabase"
import { stubClient } from "@/lib/test-support/client-stubs"
import { deliveryRpc } from "@/lib/test-support/delivery-rpc"

// Made-up customer, texts and ids.
const PHONE = "+573001110031"
const CONTACT = "contact-new"
const REPLY = "La Oiz H30 está en $12.900.000. ¿Cuánto mides? Te mando una foto 👇"
const PHOTO = { name: "Oiz H30", imageUrl: "https://example.test/oiz-h30.jpg" }

function world() {
  return new FakeSupabase({
    crm_app_settings: [],
    crm_contacts: [
      { id: CONTACT, first_name: "Camilo", whatsapp_phone: PHONE, ai_enabled: true, ai_paused_at: null },
    ],
    crm_interactions: [
      {
        contact_id: CONTACT,
        type: "whatsapp_message",
        direction: "inbound",
        body: "Valor",
        channel_message_id: "wamid.valor",
        channel_metadata: { provider: "telnyx" },
        occurred_at: new Date(Date.now() - 20_000).toISOString(),
      },
    ],
  })
}

/** Sends that answer like Telnyx (or Meta) accepting the message. */
function sender(provider: WhatsAppProvider, photoOk = true) {
  const sends: string[] = []
  const deps: BotReplyDeps = {
    sendText: async (_to, _text, options) => {
      sends.push(`text:${options?.provider}`)
      return { ok: true, messageId: provider === "telnyx" ? "tx-text-1" : "wamid.out-1" }
    },
    sendMedia: async (_to, _kind, _link, _caption, _filename, options) => {
      sends.push(`image:${options?.provider}`)
      return photoOk
        ? { ok: true, messageId: provider === "telnyx" ? "tx-photo-1" : "wamid.out-2" }
        : { ok: false, error: "rejected" }
    },
    alert: async () => {
      throw new Error("no alert expected")
    },
  }
  return { sends, deps }
}

const reply = (provider: WhatsAppProvider) => ({
  contactId: CONTACT,
  contactName: "Camilo",
  phone: PHONE,
  text: REPLY,
  photo: PHOTO,
  answering: "wamid.valor",
  provider,
})

const saved = (db: FakeSupabase): Row =>
  db.table("crm_interactions").find((r) => r.direction === "outbound")!

test("the bot's reply by the 305 is saved with the message it answers and Telnyx's ids", async () => {
  const db = world()
  const { sends, deps } = sender("telnyx")

  await sendBotReply(db.client, reply("telnyx"), deps)

  assert.deepEqual(sends, ["text:telnyx", "image:telnyx"], "text first, then the photo, by the 305")
  const row = saved(db)
  assert.equal(row.body, REPLY)
  assert.equal(row.media_url, PHOTO.imageUrl)
  assert.equal(row.channel_message_id, undefined, "Telnyx's id never goes in the unique column")
  assert.deepEqual(row.channel_metadata, {
    ai_generated: true,
    answering: "wamid.valor",
    product_photo: "Oiz H30",
    provider: "telnyx",
    telnyx_ids: ["tx-text-1", "tx-photo-1"],
    telnyx_photo_id: "tx-photo-1",
  })
})

/** Telnyx's report and the handling, on the row sendBotReply saved. */
async function report(db: FakeSupabase, code: string, telnyxId: string) {
  const { client } = stubClient(db, { rpc: deliveryRpc(db) })
  const alerts: string[] = []
  const resends: string[] = []
  const deps: Partial<DeliveryDeps> = {
    sleep: async () => {},
    sendText: async () => {
      resends.push("text")
      return { ok: true, messageId: "tx-resend-1" }
    },
    sendMedia: async () => {
      resends.push("image")
      return { ok: true, messageId: "tx-resend-1" }
    },
    alert: async (_kind, detail) => {
      alerts.push(detail)
      return true
    },
    ceiling: new AlertCeiling(),
  }
  const outcome = await recordDeliveryFailure(
    client,
    { kind: "send_failed", telnyxId, recipient: PHONE, status: "delivery_failed", code, title: "", detail: "" },
    deps
  )
  return { outcome, alerts, resends }
}

test("14-dic, first customer: Telnyx's spam filter on that reply now reaches a person", async () => {
  const db = world()
  await sendBotReply(db.client, reply("telnyx"), sender("telnyx").deps)

  const { outcome, alerts, resends } = await report(db, "40015", "tx-text-1")

  assert.equal(outcome, "alerted")
  assert.deepEqual(resends, [])
  assert.match(alerts[0], /^La respuesta del bot no le llegó a Camilo/)
  assert.equal(saved(db).channel_metadata.delivery["tx-text-1"].code, "40015")
})

test("14-dic, second customer: WhatsApp's 40008 on that reply is resent once", async () => {
  const db = world()
  await sendBotReply(db.client, reply("telnyx"), sender("telnyx").deps)

  const { outcome, resends } = await report(db, "40008", "tx-text-1")

  assert.equal(outcome, "resent", "answering was saved, so the resend knows the conversation did not move on")
  assert.deepEqual(resends, ["text"])
})

test("a 40008 on the photo of that reply resends the photo", async () => {
  const db = world()
  await sendBotReply(db.client, reply("telnyx"), sender("telnyx").deps)

  const { outcome, resends } = await report(db, "40008", "tx-photo-1")

  assert.equal(outcome, "resent")
  assert.deepEqual(resends, ["image"])
})

test("a photo refused at once: no photo on the row, and only the text's id to wait for", async () => {
  const db = world()

  await sendBotReply(db.client, reply("telnyx"), sender("telnyx", false).deps)

  const row = saved(db)
  assert.equal(row.media_url, null)
  assert.deepEqual(row.channel_metadata.telnyx_ids, ["tx-text-1"])
  assert.equal(row.channel_metadata.telnyx_photo_id, undefined)
})

test("a reply by the old number (Meta) stores nothing of Telnyx's", async () => {
  const db = world()
  const { sends, deps } = sender("meta")

  await sendBotReply(db.client, reply("meta"), deps)

  assert.deepEqual(sends, ["text:meta", "image:meta"])
  const meta = saved(db).channel_metadata
  assert.equal(meta.answering, "wamid.valor")
  assert.equal(meta.telnyx_ids, undefined)
  assert.equal(meta.provider, undefined)
})
