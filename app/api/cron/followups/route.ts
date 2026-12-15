import { NextRequest, NextResponse } from "next/server"
import { sendToOperators } from "@/lib/ai/operators"
import { createAdminClient } from "@/lib/supabase/admin"
import { generateFollowups, buildFollowupDigest } from "@/lib/ai/followups"
import { runPipelineAutomation } from "@/lib/ai/pipeline"

// ---------------------------------------------------------------------------
// GET /api/cron/followups
//
// Daily job, no AI and nothing sent to customers: (0) create/advance the lead
// of every hot contact, (1) auto-create follow-up tasks for hot leads that
// went quiet, (2) send the operator a WhatsApp digest of follow-ups due today.
// Protected by CRON_SECRET.
//
// Each step has its own deadline on one clock, so a long step 0 can no longer
// starve steps 1 and 2 (until Dec 2026 step 0 ran out the 60 s limit every
// day and steps 1-2 never ran). Steps 0-1 go newest-tagged first and stop
// taking contacts at their deadline; the result is logged as one line.
// ---------------------------------------------------------------------------

// 60 s works on Hobby with or without Fluid compute (300 s only with it, and
// it is not confirmed on this project). With 6 contacts at a time the ~350
// hot contacts take an estimated ~12 s in step 0 and ~25 s in step 1; if a
// step runs out of time, what it leaves out is the oldest-tagged (see the
// `cut` field in the log). Change only this number: the deadlines follow it.
export const maxDuration = 60

const LIMIT_MS = maxDuration * 1000
// Step 0 starts no contact after 40% of the limit, step 1 none after two
// thirds; the last third is the digest's (its WhatsApp send alone may take
// up to 15 s).
const PIPELINE_DEADLINE_MS = Math.round(LIMIT_MS * 0.4)
const FOLLOWUPS_DEADLINE_MS = Math.round((LIMIT_MS * 2) / 3)


export async function GET(request: NextRequest) {
  // Fail closed: require the CRON_SECRET bearer. Vercel Cron sends it
  // automatically when CRON_SECRET is configured; if it's unset we refuse
  // rather than run unauthenticated (this endpoint sends WhatsApp + mutates DB).
  const cronSecret = process.env.CRON_SECRET
  const auth = request.headers.get("authorization")
  if (!cronSecret || auth !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  const supabase = createAdminClient()
  const t0 = Date.now()

  // 0. Sync the sales pipeline (create/advance leads from signals)
  const pipeline = await runPipelineAutomation(supabase, {
    deadline: t0 + PIPELINE_DEADLINE_MS,
  })

  // 1. Auto-create follow-up tasks (capped per run, see followups.ts)
  const result = await generateFollowups(supabase, {
    deadline: t0 + FOLLOWUPS_DEADLINE_MS,
  })

  // 2. Build + send the admin digest
  let digestSent = false
  const digest = await buildFollowupDigest(supabase)
  if (digest) {
    const sent = await sendToOperators(digest)
    digestSent = sent.ok
  }

  const ms = Date.now() - t0
  console.log("[CronFollowups]", JSON.stringify({ pipeline, followups: result, digestSent, ms }))

  return NextResponse.json({
    status: "ok",
    pipeline,
    created: result.created,
    skipped: result.skipped,
    followups: result,
    digestSent,
    ms,
  })
}
