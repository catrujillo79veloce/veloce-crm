import { NextRequest, NextResponse } from "next/server"
import { verifyWebhookSignatureAny } from "@/lib/integrations/webhook-verify"
import { parseWhatsAppWebhook } from "@/lib/integrations/whatsapp"
import { processWhatsAppMessages } from "@/lib/whatsapp/process-inbound"

// Allow up to 60s for AI response generation + WhatsApp send
export const maxDuration = 60

// ---------------------------------------------------------------------------
// GET - Webhook verification
// ---------------------------------------------------------------------------

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams
  const mode = searchParams.get("hub.mode")
  const token = searchParams.get("hub.verify_token")
  const challenge = searchParams.get("hub.challenge")

  if (mode === "subscribe" && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    console.log("[WhatsApp] Verification successful")
    return new NextResponse(challenge, { status: 200 })
  }

  return NextResponse.json({ error: "Forbidden" }, { status: 403 })
}

// ---------------------------------------------------------------------------
// POST - Receive messages, save to CRM, generate AI response, send reply
// ---------------------------------------------------------------------------

export async function POST(request: NextRequest) {
  const rawBody = await request.text()

  // Signature verification — STRICT (fail closed).
  //
  // This used to be `if (appSecret && !verify(...))`, which silently accepted
  // every unsigned payload the moment WHATSAPP_APP_SECRET was missing or
  // renamed — an open write endpoint with no warning anywhere. All three
  // secrets belong to the same Meta app, so accepting any of them keeps this
  // resilient to an env-var mixup without widening the trust domain.
  const signature = request.headers.get("x-hub-signature-256") ?? ""
  const verified = verifyWebhookSignatureAny(rawBody, signature, [
    process.env.WHATSAPP_APP_SECRET,
    process.env.META_APP_SECRET,
    process.env.FACEBOOK_APP_SECRET,
  ])

  if (!verified) {
    console.warn("[WhatsApp Webhook] Invalid signature — rejected")
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let body: any
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  // Process: save to CRM + generate AI response + send reply
  try {
    await processWhatsAppMessages(parseWhatsAppWebhook(body))
  } catch (err) {
    console.error("[WhatsApp] Processing error:", err)
  }

  return NextResponse.json({ status: "ok" }, { status: 200 })
}
