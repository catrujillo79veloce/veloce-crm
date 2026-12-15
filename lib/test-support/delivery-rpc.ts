// ---------------------------------------------------------------------------
// The two SQL functions of supabase/migrations/010_delivery_failures.sql,
// imitated on a FakeSupabase for tests only (with stubClient's `rpc`).
//
// Each one reads and writes the row in one synchronous step, as the real
// single UPDATE does: two calls that overlap never lose each other's write.
// Same answers as the SQL: the new channel_metadata, or null when nothing
// was written. Its own tests: supabase/tests/delivery_failures.sql.
// ---------------------------------------------------------------------------

import type { FakeSupabase, Row } from "@/lib/test-support/fake-supabase"
import type { RpcAnswer } from "@/lib/test-support/client-stubs"

function isObject(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))

export function deliveryRpc(fake: FakeSupabase) {
  const rowOf = (args: Record<string, unknown>) =>
    fake.table("crm_interactions").find((r) => r.id === args.p_interaction_id)

  return {
    crm_claim_delivery_failure: (args: Record<string, unknown>): RpcAnswer => {
      const row = rowOf(args)
      const id = typeof args.p_telnyx_id === "string" ? args.p_telnyx_id : ""
      if (!row || !id || !isObject(args.p_entry)) return { data: null, error: null }
      const meta = isObject(row.channel_metadata) ? row.channel_metadata : {}
      const delivery = isObject(meta.delivery) ? meta.delivery : {}
      if (id in delivery) return { data: null, error: null }
      row.channel_metadata = { ...meta, delivery: { ...delivery, [id]: clone(args.p_entry) } }
      return { data: clone(row.channel_metadata), error: null }
    },

    crm_record_delivery_resend: (args: Record<string, unknown>): RpcAnswer => {
      const row = rowOf(args)
      const id = String(args.p_telnyx_id ?? "")
      const resent = args.p_resent
      const meta = row?.channel_metadata
      if (!row || !isObject(resent) || !isObject(meta) || !isObject(meta.delivery)) {
        return { data: null, error: null }
      }
      const entry = meta.delivery[id]
      if (!isObject(entry) || "resent" in entry) return { data: null, error: null }
      const newId = typeof resent.telnyx_id === "string" ? resent.telnyx_id : ""
      const ids: unknown[] = Array.isArray(meta.telnyx_ids) ? meta.telnyx_ids : []
      row.channel_metadata = {
        ...meta,
        delivery: { ...meta.delivery, [id]: { ...entry, resent: clone(resent) } },
        ...(newId
          ? { telnyx_ids: Array.isArray(meta.telnyx_ids) && ids.includes(newId) ? ids : [...ids, newId] }
          : {}),
      }
      return { data: clone(row.channel_metadata), error: null }
    },
  }
}
