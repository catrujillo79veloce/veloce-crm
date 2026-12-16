import type { NextRequest } from "next/server"
import { GET as runOwedReplies } from "../owed-replies/route"

// Afternoon run (5:00 PM Colombia) of the owed-replies job. Same handler as
// the morning run; a separate path because each Vercel cron fires once a day.

// The run starts no new work after 40 s (owed-replies.ts); 300 s is headroom
// for work started just before that: a slow AI reply plus a slow photo send.
export const maxDuration = 300

export async function GET(request: NextRequest) {
  return runOwedReplies(request)
}
