import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { runOwedReplies } from "@/lib/ai/owed-replies"

// ---------------------------------------------------------------------------
// GET /api/cron/owed-replies  (morning run, 10:00 AM Colombia)
//
// Answers customers the shop answered once and then left waiting. See
// lib/ai/owed-replies.ts. Two more runs live at /api/cron/owed-replies-midday
// and /api/cron/owed-replies-pm: each Vercel cron may only fire once a day, so
// three runs are three entries (the same reason followup-messages-pm exists).
//
// The hours this job may write in are enforced in the code, not by the
// schedule, so moving an entry can never make it write to a customer at night.
// ---------------------------------------------------------------------------

// The run starts no new work after 40 s (owed-replies.ts); 300 s is headroom
// for work started just before that: a slow AI reply plus a slow photo send.
export const maxDuration = 300

export async function GET(request: NextRequest) {
  // Fail closed: this endpoint sends messages to customers.
  const cronSecret = process.env.CRON_SECRET
  const auth = request.headers.get("authorization")
  if (!cronSecret || auth !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  const result = await runOwedReplies(createAdminClient())
  return NextResponse.json({ status: "ok", ...result })
}
