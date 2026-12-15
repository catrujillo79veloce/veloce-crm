// ---------------------------------------------------------------------------
// Which failed WhatsApp sends raise an alert.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { sendFailureAlert } from "@/lib/integrations/send-failures"

test("Meta token and permission errors still alert, as before", () => {
  for (const code of [190, 200, 463, 467, "190"]) {
    assert.equal(sendFailureAlert(code, "meta")?.kind, "Envío de WhatsApp fallando")
  }
  assert.equal(sendFailureAlert(131047, "meta"), null) // 24 h window: one customer
})

test("Telnyx key, balance and profile errors alert", () => {
  assert.match(sendFailureAlert("20002", "telnyx")!.kind, /llave/)
  assert.match(sendFailureAlert("http_401", "telnyx")!.kind, /llave/)
  assert.match(sendFailureAlert("20100", "telnyx")!.kind, /saldo/)
  assert.match(sendFailureAlert("10004", "telnyx")!.hint, /TELNYX_MESSAGING_PROFILE_ID/)
  assert.match(sendFailureAlert("missing_credentials", "telnyx")!.kind, /sin configurar/)
  assert.match(sendFailureAlert("40310", "telnyx")!.hint, /celular/)
})

test("Meta restricting the 305 for spam is the channel; its per-customer cap is one customer", () => {
  const restricted = sendFailureAlert("40047", "telnyx")!
  assert.match(restricted.kind, /restringido por spam/)
  assert.ok(!restricted.perCustomer)
  assert.equal(sendFailureAlert("40048", "telnyx")?.perCustomer, true)
  assert.equal(sendFailureAlert("40310", "telnyx")?.perCustomer, true)
  // Telnyx's own spam filter and WhatsApp's catch-all concern one message:
  // handled per customer by lib/whatsapp/delivery-failure.ts.
  assert.equal(sendFailureAlert("40015", "telnyx"), null)
  assert.equal(sendFailureAlert("40008", "telnyx"), null)
})

test("codes are read per transport, never across", () => {
  // 200 is a Meta permissions error; for Telnyx it means nothing.
  assert.equal(sendFailureAlert(200, "telnyx"), null)
  // 20100 is Telnyx's "insufficient funds"; Meta has no such code.
  assert.equal(sendFailureAlert("20100", "meta"), null)
})

test("timeouts, per-customer problems and missing codes stay a log line", () => {
  assert.equal(sendFailureAlert(undefined, "telnyx"), null)
  assert.equal(sendFailureAlert("", "telnyx"), null)
  assert.equal(sendFailureAlert("http_503", "telnyx"), null)
  assert.equal(sendFailureAlert("40335", "telnyx"), null) // window closed
})
