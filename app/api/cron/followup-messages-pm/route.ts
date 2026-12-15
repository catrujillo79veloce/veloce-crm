import type { NextRequest } from "next/server"
import { GET as runFollowups } from "../followup-messages/route"

// Evening run (6:00 PM Colombia) of the follow-up job. Same handler as the
// morning run; a separate path because each Vercel cron fires once a day.

// The run starts no new batch after 40 s (auto-followup.ts); 300 s
// (Hobby + Fluid compute) is only headroom for a batch started just before
// that with a slow AI reply plus its retry and a slow send.
export const maxDuration = 300

export async function GET(request: NextRequest) {
  return runFollowups(request)
}
