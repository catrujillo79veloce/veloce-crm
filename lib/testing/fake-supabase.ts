// ---------------------------------------------------------------------------
// A tiny in-memory stand-in for the Supabase client, for tests only.
//
// Supports the read calls the code under test uses: select (columns are
// ignored: whole rows come back), eq, in, gte, lte, order, limit, range,
// maybeSingle. Awaiting a query gives { data, error } like the real client.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>

export interface FakeSupabaseOptions {
  /** Tables whose reads fail, to test error handling. */
  failingTables?: string[]
}

export interface FakeSupabase {
  from(table: string): FakeQuery
  /** Every query run, as "table:filters", for assertions. */
  log: string[]
}

class FakeQuery implements PromiseLike<{ data: unknown; error: { message: string } | null }> {
  private filters: ((row: Row) => boolean)[] = []
  private described: string[] = []
  private sort: { column: string; ascending: boolean } | null = null
  private bounds: { from: number; to: number } | null = null
  private single = false

  constructor(
    private rows: Row[],
    private failing: boolean,
    private onRun: (description: string) => void,
    private table: string
  ) {}

  select(_columns?: string): this {
    return this
  }

  eq(column: string, value: unknown): this {
    this.described.push(`${column}=${String(value)}`)
    this.filters.push((row) => row[column] === value)
    return this
  }

  in(column: string, values: unknown[]): this {
    this.described.push(`${column} in ${values.length}`)
    this.filters.push((row) => values.includes(row[column]))
    return this
  }

  gte(column: string, value: string): this {
    this.filters.push((row) => String(row[column]) >= value)
    return this
  }

  lte(column: string, value: string): this {
    this.filters.push((row) => String(row[column]) <= value)
    return this
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.sort = { column, ascending: options?.ascending ?? true }
    return this
  }

  limit(count: number): this {
    this.bounds = { from: 0, to: count - 1 }
    return this
  }

  range(from: number, to: number): this {
    this.bounds = { from, to }
    return this
  }

  maybeSingle(): this {
    this.single = true
    return this
  }

  private run(): { data: unknown; error: { message: string } | null } {
    this.onRun(`${this.table}:${this.described.join(",")}`)
    if (this.failing) return { data: null, error: { message: "boom" } }
    let out = this.rows.filter((row) => this.filters.every((f) => f(row)))
    if (this.sort) {
      const { column, ascending } = this.sort
      out = [...out].sort((a, b) => {
        const x = String(a[column])
        const y = String(b[column])
        return (x < y ? -1 : x > y ? 1 : 0) * (ascending ? 1 : -1)
      })
    }
    if (this.bounds) out = out.slice(this.bounds.from, this.bounds.to + 1)
    if (this.single) return { data: out[0] ?? null, error: null }
    return { data: out, error: null }
  }

  then<A = { data: unknown; error: { message: string } | null }, B = never>(
    onFulfilled?: ((value: { data: unknown; error: { message: string } | null }) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): PromiseLike<A | B> {
    return Promise.resolve(this.run()).then(onFulfilled, onRejected)
  }
}

export function fakeSupabase(
  tables: Record<string, Row[]>,
  options: FakeSupabaseOptions = {}
): FakeSupabase {
  const log: string[] = []
  return {
    log,
    from(table: string) {
      return new FakeQuery(
        tables[table] ?? [],
        options.failingTables?.includes(table) ?? false,
        (d) => log.push(d),
        table
      )
    },
  }
}
