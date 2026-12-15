// ---------------------------------------------------------------------------
// Tests for what is stored about a message's delivery, and how the inbox
// shows it.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  deliveryStatusLabel,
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

test("the inbox says in red what did not arrive and why", () => {
  assert.deepEqual(
    deliveryStatusLabel({ delivery_failed: { code: "40015", title: "Blocked as spam - internal" } }),
    { tone: "failed", text: "No entregado · 40015 bloqueado por filtro de spam de Telnyx" }
  )
  assert.deepEqual(
    deliveryStatusLabel({ delivery_failed: { code: "40008", part: "photo" } }),
    { tone: "failed", text: "Foto no entregada · 40008 WhatsApp no lo entregó" }
  )
  // An unknown code shows Telnyx's own title.
  assert.equal(
    deliveryStatusLabel({ delivery_failed: { code: "49999", title: "Something new" } })?.text,
    "No entregado · 49999 Something new"
  )
})

test("a resent message shows it in grey; a normal one shows nothing", () => {
  assert.deepEqual(deliveryStatusLabel({ delivery_resent: { code: "40008" } }), {
    tone: "resent",
    text: "Reenviado tras una falla de entrega (40008)",
  })
  assert.equal(deliveryStatusLabel({ ai_generated: true, telnyx_ids: ["tx-1"] }), null)
  assert.equal(deliveryStatusLabel(null), null)
})
