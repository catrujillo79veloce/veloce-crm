import type { NextRequest } from "next/server"
import { GET as runFollowups } from "../followup-messages/route"

// Evening run (6:00 PM Colombia) of the follow-up job. Same handler as the
// morning run; a separate path because each Vercel cron fires once a day.

export const maxDuration = 60

export async function GET(request: NextRequest) {
  return runFollowups(request)
}
