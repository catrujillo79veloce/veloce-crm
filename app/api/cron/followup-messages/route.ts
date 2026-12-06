import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { runAutoFollowups } from "@/lib/ai/auto-followup"

// ---------------------------------------------------------------------------
// GET /api/cron/followup-messages  (morning run, 9:00 AM Colombia)
//
// Sends one follow-up to customers who stopped answering the bot, while the
// 24-hour messaging window is still open. See lib/ai/auto-followup.ts.
// The evening run lives at /api/cron/followup-messages-pm: each Vercel cron
// may only fire once a day, so the two runs are two entries.
// ---------------------------------------------------------------------------

export const maxDuration = 60

export async function GET(request: NextRequest) {
  // Fail closed: this endpoint sends messages to customers.
  const cronSecret = process.env.CRON_SECRET
  const auth = request.headers.get("authorization")
  if (!cronSecret || auth !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  const result = await runAutoFollowups(createAdminClient())
  return NextResponse.json({ status: "ok", ...result })
}
