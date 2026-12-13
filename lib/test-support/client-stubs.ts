// ---------------------------------------------------------------------------
// A FakeSupabase with what it lacks, for tests only: RPC answers, and writes
// that fail with a given database error (a unique index, a foreign key, RLS)
// while reads keep working.
// ---------------------------------------------------------------------------

import type { SupabaseClient } from "@supabase/supabase-js"
import type { FakeSupabase } from "@/lib/test-support/fake-supabase"

type DbError = { code?: string; message: string; details?: string }
export type RpcAnswer = { data: unknown; error: DbError | null }

export interface StubOptions {
  /** How each RPC answers, by function name. Unknown functions answer PGRST202. */
  rpc?: Record<string, (args: Record<string, unknown>) => RpcAnswer>
  /** Inserts and updates to this table fail with this error (reads still work). */
  failWrites?: { table: string; error: DbError }
}

/** A query chain that accepts any call and resolves to the error. */
function failing(error: DbError): unknown {
  const result = Promise.resolve({ data: null, error })
  const chain: unknown = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === "then") return result.then.bind(result)
      return () => chain
    },
  })
  return chain
}

export function stubClient(fake: FakeSupabase, options: StubOptions = {}) {
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = []
  const client = {
    from(table: string) {
      const query = fake.from(table)
      const fail = options.failWrites
      if (!fail || fail.table !== table) return query
      return new Proxy(query, {
        get(target, prop, receiver) {
          if (prop === "insert" || prop === "update") return () => failing(fail.error)
          const value = Reflect.get(target, prop, receiver)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    },
    rpc(fn: string, args: Record<string, unknown> = {}) {
      rpcCalls.push({ fn, args })
      const answer = options.rpc?.[fn]
      return Promise.resolve(
        answer
          ? answer(args)
          : { data: null, error: { code: "PGRST202", message: `Could not find the function ${fn}` } }
      )
    },
  }
  return { client: client as unknown as SupabaseClient, rpcCalls }
}

/** crm_contact_merged_into answering from a removed → keeper map. */
export function mergeLog(log: Record<string, string>) {
  return {
    crm_contact_merged_into: (args: Record<string, unknown>): RpcAnswer => ({
      data: log[String(args.p_id)] ?? null,
      error: null,
    }),
  }
}
