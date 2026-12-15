// ---------------------------------------------------------------------------
// Tests for what is stored about a message's delivery (one entry per Telnyx
// id), and how the inbox and the bot's history read it.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  deliveryByPart,
  deliveryStatusLabels,
  partOfSend,
  resendOriginOf,
  telnyxSendMetadata,
} from "@/lib/whatsapp/delivery-status"

test("a send through Telnyx keeps Telnyx's ids, the photo's apart", () => {
  assert.deepEqual(
    telnyxSendMetadata("telnyx", { ok: true, messageId: "tx-text" }, { ok: true, messageId: "tx-photo" }),
    { provider: "telnyx", telnyx_ids: ["tx-text", "tx-photo"], telnyx_photo_id: "tx-photo" }
  )
  // A photo that was refused at once has no id to wait for.
  assert.deepEqual(
    telnyxSendMetadata("telnyx", { ok: true, messageId: "tx-text" }, { ok: false }),
    { provider: "telnyx", telnyx_ids: ["tx-text"] }
  )
  // Accepted without an id in the answer: nothing to match later.
  assert.deepEqual(telnyxSendMetadata("telnyx", { ok: true }), { provider: "telnyx" })
})

test("Meta's sends store nothing of Telnyx's", () => {
  assert.deepEqual(telnyxSendMetadata("meta", { ok: true, messageId: "wamid.X" }), {})
  assert.deepEqual(telnyxSendMetadata(undefined, { ok: true, messageId: "wamid.X" }), {})
})

/** A bot reply with its photo; `delivery` as delivery-failure.ts writes it. */
const row = (delivery?: Record<string, unknown>) => ({
  ai_generated: true,
  telnyx_ids: ["tx-text", "tx-photo", "tx-resend"],
  telnyx_photo_id: "tx-photo",
  ...(delivery ? { delivery } : {}),
})

test("which part a Telnyx id carried: the photo, the text, or a resend of either", () => {
  const meta = row({
    "tx-photo": { part: "photo", code: "40008", resent: { at: "t", telnyx_id: "tx-resend" } },
  })
  assert.equal(partOfSend(meta, "tx-text"), "message")
  assert.equal(partOfSend(meta, "tx-photo"), "photo")
  assert.equal(partOfSend(meta, "tx-resend"), "photo", "the resend of the photo is the photo")
  assert.equal(resendOriginOf(meta, "tx-resend"), "tx-photo")
  assert.equal(resendOriginOf(meta, "tx-text"), null)
})

test("the inbox says in red what did not arrive and why", () => {
  assert.deepEqual(
    deliveryStatusLabels(row({ "tx-text": { part: "message", code: "40015", title: "Blocked as spam - internal" } })),
    [{ tone: "failed", text: "No entregado · 40015 bloqueado por filtro de spam de Telnyx" }]
  )
  assert.deepEqual(deliveryStatusLabels(row({ "tx-photo": { part: "photo", code: "40008" } })), [
    { tone: "failed", text: "Foto no entregada · 40008 WhatsApp no lo entregó" },
  ])
  // An unknown code shows Telnyx's own title.
  assert.equal(
    deliveryStatusLabels(row({ "tx-text": { part: "message", code: "49999", title: "Something new" } }))[0]?.text,
    "No entregado · 49999 Something new"
  )
})

test("text and photo both failed: one line for each, the text first", () => {
  const meta = row({
    "tx-photo": { part: "photo", code: "40008" },
    "tx-text": { part: "message", code: "40008" },
  })
  assert.deepEqual(
    deliveryStatusLabels(meta).map((l) => l.text),
    ["No entregado · 40008 WhatsApp no lo entregó", "Foto no entregada · 40008 WhatsApp no lo entregó"]
  )
  assert.equal(deliveryByPart(meta).message?.state, "failed")
  assert.equal(deliveryByPart(meta).photo?.state, "failed")
})

test("resent: grey while the resend holds, red again if the resend failed too", () => {
  const resent = row({
    "tx-text": { part: "message", code: "40008", resent: { at: "t", telnyx_id: "tx-resend" } },
  })
  assert.deepEqual(deliveryStatusLabels(resent), [
    { tone: "resent", text: "Reenviado tras una falla de entrega (40008)" },
  ])
  assert.equal(deliveryByPart(resent).message?.state, "resent")

  const failedAgain = row({
    "tx-text": { part: "message", code: "40008", resent: { at: "t", telnyx_id: "tx-resend" } },
    "tx-resend": { part: "message", code: "40015", resend_of: "tx-text" },
  })
  assert.deepEqual(deliveryStatusLabels(failedAgain), [
    {
      tone: "failed",
      text: "No entregado · 40015 bloqueado por filtro de spam de Telnyx (también falló el reenvío)",
    },
  ])
})

test("only the photo was resent: the text shows nothing", () => {
  const meta = row({
    "tx-photo": { part: "photo", code: "40008", resent: { at: "t", telnyx_id: "tx-resend" } },
  })
  assert.deepEqual(deliveryStatusLabels(meta), [
    { tone: "resent", text: "Foto reenviada tras una falla de entrega (40008)" },
  ])
  assert.equal(deliveryByPart(meta).message, undefined)
})

test("a normal message shows nothing", () => {
  assert.deepEqual(deliveryStatusLabels({ ai_generated: true, telnyx_ids: ["tx-1"] }), [])
  assert.deepEqual(deliveryStatusLabels(null), [])
  assert.deepEqual(deliveryStatusLabels({ delivery: "garbage" }), [])
})
