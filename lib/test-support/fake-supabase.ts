// ---------------------------------------------------------------------------
// In-memory stand-in for the Supabase client, for tests only.
//
// Covers the query-builder calls the bot's reply path uses (select / insert /
// update with eq, neq, in, is, not, gte, lte, gt, lt, or, order, limit,
// single, maybeSingle), so a test can run the real functions against a small
// table set and then look at what they wrote. Not a database: no joins, no
// RPC, and `or` understands only flat "col.op.value" lists.
// ---------------------------------------------------------------------------

import type { createAdminClient } from "@/lib/supabase/admin"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>
type Result = { data: unknown; error: { code?: string; message: string } | null }

const ISO = /^\d{4}-\d{2}-\d{2}T/

function read(row: Row, column: string): unknown {
  const [col, key] = column.split("->>")
  const value = row[col]
  if (key === undefined) return value
  if (!value || typeof value !== "object") return null
  const inner = (value as Row)[key]
  return inner === undefined || inner === null ? null : String(inner)
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === "string" && typeof b === "string" && ISO.test(a) && ISO.test(b)) {
    return Date.parse(a) - Date.parse(b)
  }
  if (typeof a === "number" && typeof b === "number") return a - b
  return String(a).localeCompare(String(b))
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || a === undefined || b === null || b === undefined) return false
  return String(a) === String(b)
}

function literal(raw: string): unknown {
  if (raw === "null") return null
  if (raw === "true") return true
  if (raw === "false") return false
  return raw
}

/** SQL LIKE (case-sensitive): % is any run of characters, _ is one. */
function likePattern(pattern: string): RegExp {
  const body = pattern
    .split("")
    .map((ch) => (ch === "%" ? ".*" : ch === "_" ? "." : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("")
  return new RegExp(`^${body}$`, "s")
}

function test(op: string, a: unknown, b: unknown): boolean {
  switch (op) {
    case "eq":
      return equal(a, b)
    case "neq":
      return !equal(a, b)
    case "is":
      return b === null ? a === null || a === undefined : a === b
    case "gt":
      return a != null && compare(a, b) > 0
    case "gte":
      return a != null && compare(a, b) >= 0
    case "lt":
      return a != null && compare(a, b) < 0
    case "lte":
      return a != null && compare(a, b) <= 0
    case "in":
      return Array.isArray(b) && b.some((v) => equal(a, v))
    case "like":
      return typeof a === "string" && typeof b === "string" && likePattern(b).test(a)
    default:
      throw new Error(`fake-supabase: operator ${op} not supported`)
  }
}

class FakeQuery implements PromiseLike<Result> {
  private action: "select" | "insert" | "update" = "select"
  private payload: Row | Row[] = {}
  private returning = false
  private filters: ((row: Row) => boolean)[] = []
  private sort: { column: string; ascending: boolean } | null = null
  private max: number | null = null
  private shape: "many" | "single" | "maybeSingle" = "many"

  constructor(
    private db: FakeSupabase,
    private table: string
  ) {}

  // Columns are ignored: whole rows come back.
  select(..._columns: unknown[]): this {
    if (this.action !== "select") this.returning = true
    return this
  }
  insert(rows: Row | Row[]): this {
    this.action = "insert"
    this.payload = rows
    return this
  }
  update(patch: Row): this {
    this.action = "update"
    this.payload = patch
    return this
  }

  private where(column: string, op: string, value: unknown, negate = false): this {
    this.filters.push((row) => test(op, read(row, column), value) !== negate)
    return this
  }
  eq(column: string, value: unknown) {
    return this.where(column, "eq", value)
  }
  neq(column: string, value: unknown) {
    return this.where(column, "neq", value)
  }
  in(column: string, values: unknown[]) {
    return this.where(column, "in", values)
  }
  is(column: string, value: unknown) {
    return this.where(column, "is", value)
  }
  gt(column: string, value: unknown) {
    return this.where(column, "gt", value)
  }
  gte(column: string, value: unknown) {
    return this.where(column, "gte", value)
  }
  lt(column: string, value: unknown) {
    return this.where(column, "lt", value)
  }
  lte(column: string, value: unknown) {
    return this.where(column, "lte", value)
  }
  not(column: string, op: string, value: unknown) {
    return this.where(column, op, value, true)
  }
  like(column: string, pattern: string) {
    return this.where(column, "like", pattern)
  }
  /** Flat PostgREST list: "a.eq.true,b.not.is.null". */
  or(expression: string): this {
    const conditions = expression.split(",").map((part) => {
      const bits = part.split(".")
      const negate = bits[1] === "not"
      const op = negate ? bits[2] : bits[1]
      const value = literal(bits.slice(negate ? 3 : 2).join("."))
      return (row: Row) => test(op, read(row, bits[0]), value) !== negate
    })
    this.filters.push((row) => conditions.some((c) => c(row)))
    return this
  }
  order(column: string, opts: { ascending?: boolean } = {}): this {
    this.sort = { column, ascending: opts.ascending ?? true }
    return this
  }
  limit(n: number): this {
    this.max = n
    return this
  }
  single(): this {
    this.shape = "single"
    return this
  }
  maybeSingle(): this {
    this.shape = "maybeSingle"
    return this
  }

  then<A = Result, B = never>(
    onFulfilled?: ((value: Result) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): PromiseLike<A | B> {
    return Promise.resolve()
      .then(() => this.run())
      .then(onFulfilled, onRejected)
  }

  private run(): Result {
    const rows = this.db.table(this.table)
    let out: Row[]

    if (this.action === "insert") {
      const incoming = (Array.isArray(this.payload) ? this.payload : [this.payload]).map(
        (r) => ({ id: this.db.newId(), created_at: new Date().toISOString(), ...r })
      )
      for (const r of incoming) {
        const id = r.channel_message_id
        if (id != null && rows.some((x) => x.channel_message_id === id)) {
          return { data: null, error: { code: "23505", message: "duplicate key" } }
        }
      }
      rows.push(...incoming)
      if (!this.returning) return { data: null, error: null }
      out = incoming
    } else if (this.action === "update") {
      out = rows.filter((r) => this.filters.every((f) => f(r)))
      for (const r of out) Object.assign(r, this.payload)
      if (!this.returning) return { data: null, error: null }
    } else {
      out = rows.filter((r) => this.filters.every((f) => f(r)))
      if (this.sort) {
        const { column, ascending } = this.sort
        out = [...out].sort((a, b) => {
          const d = compare(read(a, column), read(b, column))
          return ascending ? d : -d
        })
      }
      if (this.max !== null) out = out.slice(0, this.max)
    }

    const copies = out.map((r) => ({ ...r }))
    if (this.shape === "many") return { data: copies, error: null }
    if (copies.length > 1) {
      return { data: null, error: { code: "PGRST116", message: "more than one row" } }
    }
    if (copies.length === 0 && this.shape === "single") {
      return { data: null, error: { code: "PGRST116", message: "no rows" } }
    }
    return { data: copies[0] ?? null, error: null }
  }
}

export class FakeSupabase {
  private tables: Record<string, Row[]> = {}
  private seq = 0

  constructor(seed: Record<string, Row[]> = {}) {
    for (const [name, rows] of Object.entries(seed)) {
      this.tables[name] = rows.map((r) => ({ ...r }))
    }
  }

  from(table: string): FakeQuery {
    return new FakeQuery(this, table)
  }

  /** The live rows of a table (tests read and change them directly). */
  table(name: string): Row[] {
    return (this.tables[name] ??= [])
  }

  newId(): string {
    return `fake-${++this.seq}`
  }

  /** Typed as the real client, for the functions under test. */
  get client(): ReturnType<typeof createAdminClient> {
    return this as unknown as ReturnType<typeof createAdminClient>
  }
}
