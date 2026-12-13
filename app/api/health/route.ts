import { NextRequest, NextResponse } from "next/server"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { CHAT_MODEL } from "@/lib/ai/models"
import { checkTelnyxHealth } from "@/lib/integrations/telnyx"

export const dynamic = "force-dynamic"

// Authorize either a logged-in CRM team member (browser) or a Bearer token
// matching CRON_SECRET (programmatic/monitoring). This route runs live, paid
// API calls and reports credential status, so it must NOT be public.
async function isAuthorized(request: NextRequest): Promise<boolean> {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret) {
    const auth = request.headers.get("authorization")
    if (auth === `Bearer ${cronSecret}`) return true
  }

  try {
    const supabase = createServerSupabaseClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) return false
    const { data: member } = await supabase
      .from("crm_team_members")
      .select("id")
      .eq("auth_user_id", user.id)
      .eq("is_active", true)
      .single()
    return !!member
  } catch {
    return false
  }
}

export async function GET(request: NextRequest) {
  if (!(await isAuthorized(request))) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 })
  }

  const checks: Record<string, string> = {}

  // Env var PRESENCE only — never echo any portion of a secret value.
  const vars = [
    "WHATSAPP_PHONE_NUMBER_ID",
    "WHATSAPP_ACCESS_TOKEN",
    "WHATSAPP_APP_SECRET",
    "ANTHROPIC_API_KEY",
    "NEXT_PUBLIC_SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "FACEBOOK_PAGE_ACCESS_TOKEN",
    "FACEBOOK_APP_SECRET",
    "FACEBOOK_VERIFY_TOKEN",
    "FACEBOOK_PAGE_ID",
    "INSTAGRAM_ACCESS_TOKEN",
    "INSTAGRAM_APP_SECRET",
    "INSTAGRAM_VERIFY_TOKEN",
    // Without these two, no device can ever be alerted of a new message.
    "NEXT_PUBLIC_VAPID_PUBLIC_KEY",
    "VAPID_PRIVATE_KEY",
    // The 305 (customer-facing WhatsApp) runs on Telnyx.
    "TELNYX_API_KEY",
    "TELNYX_PUBLIC_KEY",
    "TELNYX_WHATSAPP_NUMBER",
    "TELNYX_MESSAGING_PROFILE_ID",
  ]
  for (const v of vars) {
    checks[v] = process.env[v] ? "OK" : "MISSING"
  }

  // How many devices would actually receive a "new message" push right now.
  // Zero here means the CRM is silent no matter how well the webhooks run.
  try {
    const supabase = createServerSupabaseClient()
    const { count, error } = await supabase
      .from("crm_push_subscriptions")
      .select("id", { count: "exact", head: true })
    checks["PUSH_DEVICES"] = error
      ? `FAIL: ${error.message}`
      : count && count > 0
        ? `OK (${count})`
        : "FAIL: ningún dispositivo suscrito"
  } catch (e: unknown) {
    checks["PUSH_DEVICES"] = `FAIL: ${e instanceof Error ? e.message : String(e)}`
  }

  // Live Anthropic test against the SAME model production uses (so a retired
  // model id is caught here before customers hit the failure).
  checks["ANTHROPIC_MODEL"] = CHAT_MODEL
  try {
    const { default: Anthropic } = await import("@anthropic-ai/sdk")
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
    const msg = await client.messages.create({
      model: CHAT_MODEL,
      max_tokens: 20,
      messages: [{ role: "user", content: "di hola" }],
    })
    checks["ANTHROPIC_TEST"] = msg.content[0]?.type === "text" ? "OK" : "OK (no text)"
  } catch (e: unknown) {
    checks["ANTHROPIC_TEST"] = `FAIL: ${e instanceof Error ? e.message : String(e)}`
  }

  // Live WhatsApp Graph reachability (status only — no raw payload echoed).
  try {
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID
    const token = process.env.WHATSAPP_ACCESS_TOKEN
    const res = await fetch(
      `https://graph.facebook.com/v25.0/${phoneNumberId}?fields=display_phone_number,status`,
      { headers: { Authorization: `Bearer ${token}` } }
    )
    checks["WHATSAPP_TEST"] = res.ok ? "OK" : `FAIL: HTTP ${res.status}`
  } catch (e: unknown) {
    checks["WHATSAPP_TEST"] = `FAIL: ${e instanceof Error ? e.message : String(e)}`
  }

  // Live Telnyx check: key, balance and messaging profile behind the 305.
  Object.assign(checks, await checkTelnyxHealth())

  return NextResponse.json(checks)
}
