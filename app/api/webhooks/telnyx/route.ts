import { NextRequest, NextResponse } from "next/server"
import { waitUntil } from "@vercel/functions"
import { createAdminClient } from "@/lib/supabase/admin"
import {
  parseTelnyxWebhook,
  verifyTelnyxSignature,
} from "@/lib/integrations/telnyx"
import { processWhatsAppMessages } from "@/lib/whatsapp/process-inbound"
import { processBusinessAppEcho } from "@/lib/whatsapp/process-echo"
import { parseProfileName, saveProfileName } from "@/lib/whatsapp/profile-name"
import {
  buildTelnyxCapture,
  storeTelnyxCapture,
  storeWabaCapture,
} from "@/lib/integrations/telnyx-capture"
import {
  deliveryDeadline,
  recordDeliveryFailure,
} from "@/lib/whatsapp/delivery-failure"

// ---------------------------------------------------------------------------
// POST /api/webhooks/telnyx
//
// WhatsApp messages for the shop's own number, relayed by Telnyx
// (coexistence). Same pipeline as the Meta webhook; see lib/integrations/
// telnyx.ts for what is translated and how it is configured.
//
// Telnyx wants a 2xx quickly (its messaging docs: within 10 s for API v2;
// older pages said 2 s). Otherwise it sends the same webhook again at once,
// with no backoff (up to 2 tries per URL, then the failover URL), and a lost
// acknowledgment can repeat it too. The bot needs longer than that to
// answer, and an undelivered-message report may wait ~15 s to resend. So the
// request is acknowledged as soon as its signature is checked, and the work
// continues in the background (waitUntil keeps the function alive until
// maxDuration). Repeats are harmless: every path de-duplicates by message id
// (inbound and echoes by WhatsApp's id, delivery reports by Telnyx's id).
// ---------------------------------------------------------------------------

export const maxDuration = 60

export async function POST(request: NextRequest) {
  // The background work gets what is left of maxDuration from here.
  const startedAt = Date.now()
  const publicKey = process.env.TELNYX_PUBLIC_KEY
  if (!publicKey) {
    // Not configured yet: refuse rather than accept unsigned traffic.
    return NextResponse.json({ error: "Telnyx not configured" }, { status: 503 })
  }

  const rawBody = await request.text()
  const verified = verifyTelnyxSignature({
    rawBody,
    signature: request.headers.get("telnyx-signature-ed25519"),
    timestamp: request.headers.get("telnyx-timestamp"),
    publicKey,
  })
  if (!verified) {
    console.warn("[Telnyx Webhook] Invalid signature — rejected")
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let body: any
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  waitUntil(
    handle(body, startedAt).catch((err) =>
      console.error("[Telnyx] Processing error:", err)
    )
  )
  return NextResponse.json({ status: "ok" }, { status: 200 })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function handle(body: any, startedAt: number): Promise<void> {
  const event = parseTelnyxWebhook(body)

  switch (event.kind) {
    case "inbound":
      await processWhatsAppMessages([event.message])
      await captureShape(body, event.message.messageId) // TEMPORARY
      return

    case "echo": {
      const outcome = await processBusinessAppEcho(createAdminClient(), event.echo)
      console.log("[Telnyx] Business app message:", outcome)
      await captureShape(body, `echo:${event.echo.messageId}`) // TEMPORARY
      return
    }

    case "id_mapping": {
      // Alerts are stored under Telnyx's id; the operator's reply quotes the
      // WhatsApp id. Re-key the alert so that reply can find it.
      const supabase = createAdminClient()
      await supabase
        .from("crm_admin_alerts")
        .update({ wa_message_id: event.whatsappId })
        .eq("wa_message_id", event.telnyxId)
      return
    }

    case "send_failed": {
      // console.error, not log: Vercel keeps error groups for days, plain
      // logs only for an hour.
      console.error(
        "[Telnyx] Message not delivered:",
        event.telnyxId,
        event.status || "-",
        event.code || "-",
        event.title || "-",
        event.detail && event.detail !== event.title ? event.detail : "-",
        event.meta !== undefined ? JSON.stringify(event.meta).slice(0, 500) : "-"
      )
      // Marked on the message, resent once if temporary, a person told
      // otherwise: lib/whatsapp/delivery-failure.ts. Within this function's
      // time, counted from when the report arrived.
      const outcome = await recordDeliveryFailure(
        createAdminClient(),
        event,
        {},
        { deadline: deliveryDeadline(startedAt, maxDuration) }
      )
      console.log("[Telnyx] Undelivered message handled:", outcome)
      return
    }

    default: {
      // The account-level copy of a message: the only one with the
      // customer's WhatsApp name.
      const profile = parseProfileName(body)
      if (profile) {
        const outcome = await saveProfileName(createAdminClient(), profile)
        console.log("[Telnyx] Profile name:", outcome)
        return
      }
      console.log("[Telnyx] Ignored event:", event.reason)
      await captureAccountEvent(body) // TEMPORARY
    }
  }
}

// TEMPORARY: the account-level copy (whatsapp.messages) may carry the
// customer's profile name, which message.received never does.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function captureAccountEvent(body: any): Promise<void> {
  const capture = buildTelnyxCapture(body)
  if (capture?.reason === "waba_messages") {
    await storeWabaCapture(createAdminClient(), capture)
  }
}

// TEMPORARY: record where Telnyx puts the sender's identity, on the message's
// own row. See lib/integrations/telnyx-capture.ts; remove with it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function captureShape(body: any, channelMessageId: string): Promise<void> {
  const capture = buildTelnyxCapture(body)
  if (capture) {
    await storeTelnyxCapture(createAdminClient(), channelMessageId, capture)
  }
}
