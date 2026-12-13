// ---------------------------------------------------------------------------
// POST /api/contacts/:id/merge, after the team check: validate the request,
// call crm_merge_contacts with the user's session, answer in Spanish.
// ---------------------------------------------------------------------------

import type { SupabaseClient } from "@supabase/supabase-js"
import { mergeFailure } from "@/lib/contacts/merge-errors"

export interface MergeResponse {
  status: number
  body: {
    success: boolean
    error?: string
    keeper_id?: string
    removed_id?: string
    moved_counts?: Record<string, number>
    dropped_counts?: Record<string, number>
  }
}

interface MergeResult {
  keeper_id?: string
  removed_id?: string
  moved_counts?: Record<string, number>
  dropped_counts?: Record<string, number>
}

/** Same contact? Ids are uuids: "ABC…" and "abc…" are one id. */
function sameId(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

/** Merge `duplicateId` into `keeperId` (the survivor). */
export async function mergeContactsRequest(
  supabase: Pick<SupabaseClient, "rpc">,
  keeperId: string,
  duplicateId: unknown
): Promise<MergeResponse> {
  if (!duplicateId || typeof duplicateId !== "string") {
    return { status: 400, body: { success: false, error: "Se requiere duplicateId" } }
  }
  if (sameId(duplicateId, keeperId)) {
    return {
      status: 400,
      body: { success: false, error: "No puedes fusionar un contacto consigo mismo" },
    }
  }

  // Atomic: on any error nothing changed.
  const { data, error } = await supabase.rpc("crm_merge_contacts", {
    p_keeper: keeperId,
    p_duplicate: duplicateId,
    p_reason: "dialog",
  })

  if (error) {
    console.error("[Merge] RPC error:", error)
    const failure = mergeFailure(error)
    return { status: failure.status, body: { success: false, error: failure.error } }
  }

  const result = (data ?? {}) as MergeResult
  console.log("[Merge] Contact merged:", {
    keeper: keeperId,
    removed: duplicateId,
    moved: result.moved_counts,
    dropped: result.dropped_counts,
  })
  return {
    status: 200,
    body: {
      success: true,
      keeper_id: result.keeper_id ?? keeperId,
      removed_id: result.removed_id ?? duplicateId,
      moved_counts: result.moved_counts ?? {},
      dropped_counts: result.dropped_counts ?? {},
    },
  }
}
