import type { SupabaseClient } from "@supabase/supabase-js"
import type { LeadStatus } from "@/lib/types"

/**
 * The position that puts a lead first in a column: one below the lowest.
 *
 * The board draws 30 cards per column. New leads used to get the HIGHEST
 * position (the bottom), and almost every other lead shares position 0, so
 * anything that is not strictly first can end up behind "Ver más".
 */
export async function topOfStage(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: Pick<SupabaseClient<any, any, any>, "from">,
  status: LeadStatus
): Promise<number> {
  const { data } = await supabase
    .from("crm_leads")
    .select("position")
    .eq("status", status)
    .order("position", { ascending: true })
    .limit(1)
  const lowest = (data as { position: number }[] | null)?.[0]?.position ?? 1
  return Math.min(lowest, 1) - 1
}
