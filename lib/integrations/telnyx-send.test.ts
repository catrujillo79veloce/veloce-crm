// ---------------------------------------------------------------------------
// Tests for sending through Telnyx when Telnyx does not answer.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { sendTelnyxWhatsAppText } from "@/lib/integrations/telnyx"

/** Run `body` with made-up Telnyx settings and a stand-in for fetch. */
async function withFakeTelnyx(
  fakeFetch: (url: string, init: RequestInit) => Promise<Response>,
  body: () => Promise<void>
) {
  const saved = {
    fetch: globalThis.fetch,
    key: process.env.TELNYX_API_KEY,
    number: process.env.TELNYX_WHATSAPP_NUMBER,
  }
  globalThis.fetch = fakeFetch as typeof fetch
  process.env.TELNYX_API_KEY = "test-key"
  process.env.TELNYX_WHATSAPP_NUMBER = "+15550000000"
  try {
    await body()
  } finally {
    globalThis.fetch = saved.fetch
    if (saved.key === undefined) delete process.env.TELNYX_API_KEY
    else process.env.TELNYX_API_KEY = saved.key
    if (saved.number === undefined) delete process.env.TELNYX_WHATSAPP_NUMBER
    else process.env.TELNYX_WHATSAPP_NUMBER = saved.number
  }
}

test("every send carries a time limit", async () => {
  let signal: AbortSignal | null | undefined
  await withFakeTelnyx(
    async (_url, init) => {
      signal = init.signal
      return new Response(JSON.stringify({ data: { id: "msg-1" } }), { status: 200 })
    },
    async () => {
      const result = await sendTelnyxWhatsAppText("+573001110030", "Hola")
      assert.deepEqual(result, { ok: true, messageId: "msg-1" })
    }
  )
  assert.ok(signal instanceof AbortSignal, "fetch got a signal")
})

test("Telnyx not answering in time is a failed send, like a network error", async () => {
  await withFakeTelnyx(
    async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
    },
    async () => {
      const result = await sendTelnyxWhatsAppText("+573001110030", "Hola")
      assert.equal(result.ok, false)
      assert.equal(result.error, "Error de red contactando a Telnyx")
    }
  )
})
