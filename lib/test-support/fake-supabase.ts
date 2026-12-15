// ---------------------------------------------------------------------------
// In-memory stand-in for the Supabase client, for tests only.
//
// Covers the query-builder calls the bot's reply path uses (select / insert /
// update with eq, neq, in, is, like, ilike, not, gte, lte, gt, lt, contains
// (jsonb @>), or, order, limit, range, single, maybeSingle), so a test can run
// the real functions against a small
// table set and then look at what they wrote. Not a database: no joins, no
// RPC, and `or` understands only flat "col.op.value" lists.
//
// The constraints the ingest code depends on are imitated: the unique index
// on crm_interactions.channel_message_id, the three unique indexes of
// crm_contacts (WhatsApp key, instagram_id, facebook_id) on insert and
// update, and, when a test asks for it, the foreign key from
// crm_interactions.contact_id to crm_contacts and, on insert, required (NOT
// NULL) columns and partial unique indexes. Rows a test seeds directly are
// not checked, so a test can still start from duplicates made before the
// indexes existed.
// ---------------------------------------------------------------------------

import type { createAdminClient } from "@/lib/supabase/admin"
import { CONTACT_UNIQUE_INDEXES, whatsappKey } from "@/lib/contacts/identity"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>
type DbError = { code?: string; message: string; details?: string }
type Result = { data: unknown; error: DbError | null }

export interface FakeOptions {
  /**
   * Refuse a crm_interactions row whose contact_id is not in crm_contacts
   * (23503), like the real foreign key. Off by default: many tests save
   * messages for contacts they never seed.
   */
  contactForeignKey?: boolean
  /**
   * Per table, the columns an insert must give a value for (NOT NULL with no
   * default), refused with 23502 like the real table, e.g.
   * { crm_tasks: ["title", "assigned_to", "created_by"] }. Off by default.
   */
  notNull?: Record<string, string[]>
  /**
   * Partial unique indexes checked on insert (23505), e.g. one open
   * follow-up task per contact. A row counts only if `where` holds and none
   * of its key columns is null, as in Postgres.
   */
  uniqueWhere?: {
    table: string
    name: string
    columns: string[]
    where: (row: Row) => boolean
  }[]
}

/** crm_contacts' unique indexes: the column each guards and its key. */
const CONTACT_INDEXES: { column: string; name: string; key: (row: Row) => string | null }[] = [
  {
    column: "whatsapp_phone",
    name: CONTACT_UNIQUE_INDEXES.whatsapp_phone,
    key: (row) => whatsappKey(row.whatsapp_phone),
  },
  {
    column: "instagram_id",
    name: CONTACT_UNIQUE_INDEXES.instagram_id,
    key: (row) => (row.instagram_id ? String(row.instagram_id) : null),
  },
  {
    column: "facebook_id",
    name: CONTACT_UNIQUE_INDEXES.facebook_id,
    key: (row) => (row.facebook_id ? String(row.facebook_id) : null),
  },
]

function uniqueViolation(name: string, key: string): DbError {
  return {
    code: "23505",
    message: `duplicate key value violates unique constraint "${name}"`,
    details: `Key (${name})=(${key}) already exists.`,
  }
}

/**
 * The first unique index of crm_contacts that `changed` would break, given
 * the table as it would be afterwards (`after`). Only the indexes whose
 * column `columns` touches are checked, as an update leaves the rest alone.
 */
function contactConflict(changed: Row[], after: Row[], columns: string[]): DbError | null {
  for (const index of CONTACT_INDEXES) {
    if (!columns.includes(index.column)) continue
    for (const row of changed) {
      const key = index.key(row)
      if (key === null) continue
      if (after.some((other) => other !== row && index.key(other) === key)) {
        return uniqueViolation(index.name, key)
      }
    }
  }
  return null
}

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

/** SQL LIKE pattern ("%" any run, "_" one character) as a regular expression. */
function likePattern(pattern: string, ignoreCase: boolean): RegExp {
  const body = pattern
    .split("")
    .map((ch) => (ch === "%" ? ".*" : ch === "_" ? "." : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("")
  return new RegExp(`^${body}$`, ignoreCase ? "is" : "s")
}

/** jsonb `a @> b`: every key and array element of b is found in a. */
function containsJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(b)) {
    return Array.isArray(a) && b.every((x) => a.some((y) => containsJson(y, x)))
  }
  if (b && typeof b === "object") {
    return (
      !!a &&
      typeof a === "object" &&
      !Array.isArray(a) &&
      Object.entries(b).every(([k, v]) => containsJson((a as Row)[k], v))
    )
  }
  return a === b
}

function test(op: string, a: unknown, b: unknown): boolean {
  switch (op) {
    case "cs":
      return containsJson(a, b)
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
    case "in": {
      // An array from .in(), or PostgREST's "(a,b)" text from .not(col, "in", ...).
      const list = Array.isArray(b)
        ? b
        : typeof b === "string" && /^\(.*\)$/.test(b)
          ? b.slice(1, -1).split(",")
          : null
      return list !== null && list.some((v) => equal(a, v))
    }
    case "like":
    case "ilike":
      return a != null && likePattern(String(b), op === "ilike").test(String(a))
    default:
      throw new Error(`fake-supabase: operator ${op} not supported`)
  }
}

class FakeQuery implements PromiseLike<Result> {
  private action: "select" | "insert" | "update" = "select"
  private payload: Row | Row[] = {}
  private returning = false
  private filters: ((row: Row) => boolean)[] = []
  private sort: { column: string; ascending: boolean }[] = []
  private max: number | null = null
  private skip = 0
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
  like(column: string, pattern: string) {
    return this.where(column, "like", pattern)
  }
  ilike(column: string, pattern: string) {
    return this.where(column, "ilike", pattern)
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
  contains(column: string, value: unknown) {
    return this.where(column, "cs", value)
  }
  not(column: string, op: string, value: unknown) {
    return this.where(column, op, value, true)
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
  /** Each call adds a sort key after the earlier ones, as in PostgREST. */
  order(column: string, opts: { ascending?: boolean } = {}): this {
    this.sort.push({ column, ascending: opts.ascending ?? true })
    return this
  }
  limit(n: number): this {
    this.max = n
    return this
  }
  /** Rows `from` to `to`, both included (0-based). */
  range(from: number, to: number): this {
    this.skip = from
    this.max = to - from + 1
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
          return {
            data: null,
            error: {
              code: "23505",
              message: 'duplicate key value violates unique constraint "idx_crm_interactions_channel_msg"',
            },
          }
        }
      }
      if (this.table === "crm_contacts") {
        const conflict = contactConflict(
          incoming,
          [...rows, ...incoming],
          CONTACT_INDEXES.map((i) => i.column)
        )
        if (conflict) return { data: null, error: conflict }
      }
      for (const column of this.db.options.notNull?.[this.table] ?? []) {
        if (incoming.some((r) => r[column] === undefined || r[column] === null)) {
          return {
            data: null,
            error: {
              code: "23502",
              message: `null value in column "${column}" of relation "${this.table}" violates not-null constraint`,
            },
          }
        }
      }
      for (const index of this.db.options.uniqueWhere ?? []) {
        if (index.table !== this.table) continue
        const key = (r: Row) =>
          index.where(r) && index.columns.every((c) => r[c] != null)
            ? JSON.stringify(index.columns.map((c) => r[c]))
            : null
        const taken = new Set(rows.map(key).filter((k) => k !== null))
        for (const r of incoming) {
          const k = key(r)
          if (k === null) continue
          if (taken.has(k)) return { data: null, error: uniqueViolation(index.name, k) }
          taken.add(k)
        }
      }
      if (this.table === "crm_interactions" && this.db.options.contactForeignKey) {
        const contacts = this.db.table("crm_contacts")
        const orphan = incoming.find(
          (r) => r.contact_id != null && !contacts.some((c) => c.id === r.contact_id)
        )
        if (orphan) {
          return {
            data: null,
            error: {
              code: "23503",
              message:
                'insert or update on table "crm_interactions" violates foreign key constraint "crm_interactions_contact_id_fkey"',
              details: `Key (contact_id)=(${orphan.contact_id}) is not present in table "crm_contacts".`,
            },
          }
        }
      }
      rows.push(...incoming)
      if (!this.returning) return { data: null, error: null }
      out = incoming
    } else if (this.action === "update") {
      out = rows.filter((r) => this.filters.every((f) => f(r)))
      if (this.table === "crm_contacts" && out.length > 0) {
        const patch = this.payload as Row
        const patched = out.map((r) => ({ ...r, ...patch }))
        const after = rows.map((r) => {
          const i = out.indexOf(r)
          return i === -1 ? r : patched[i]
        })
        const conflict = contactConflict(patched, after, Object.keys(patch))
        if (conflict) return { data: null, error: conflict }
      }
      for (const r of out) Object.assign(r, this.payload)
      if (!this.returning) return { data: null, error: null }
    } else {
      out = rows.filter((r) => this.filters.every((f) => f(r)))
      if (this.sort.length > 0) {
        out = [...out].sort((a, b) => {
          for (const { column, ascending } of this.sort) {
            const d = compare(read(a, column), read(b, column))
            if (d !== 0) return ascending ? d : -d
          }
          return 0
        })
      }
      out = out.slice(this.skip, this.max === null ? undefined : this.skip + this.max)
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

  constructor(
    seed: Record<string, Row[]> = {},
    readonly options: FakeOptions = {}
  ) {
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
