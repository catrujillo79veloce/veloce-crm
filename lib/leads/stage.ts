import type { LeadStatus } from "@/lib/types"

const isClosed = (s: LeadStatus) => s === "won" || s === "lost"

/**
 * The columns that change when a lead moves to `to`. The close date is set on
 * won/lost and cleared when the lead is reopened: the monthly sales report and
 * the daily pipeline (lib/ai/pipeline.ts) both read it.
 */
export function stageChange(
  to: LeadStatus,
  now: Date = new Date()
): { status: LeadStatus; closed_at: string | null } {
  return { status: to, closed_at: isClosed(to) ? now.toISOString() : null }
}
