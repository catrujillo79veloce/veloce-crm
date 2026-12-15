// ---------------------------------------------------------------------------
// Tests for the live Realtime subscription (live-channel.ts, behind
// useLiveTable). The fake client copies what realtime-js 2.103 + phoenix do:
// channel(name) hands back an existing channel of that name; removing one
// leaves it at once (canPush is false), so its subscribe callback hears
// CLOSED before removeChannel's first await, and it leaves the client's list.
//
// The night of 14 December one phone ran a join and a resync every second
// for minutes after a single reconnect; the first test is that night.
//
//   npm test
// ---------------------------------------------------------------------------

import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import type { SupabaseClient } from "@supabase/supabase-js"

import {
  MAX_BACKOFF_MS,
  MIN_RESYNC_GAP_MS,
  STABLE_MS,
  startLiveChannel,
  type LiveStatus,
} from "@/lib/realtime/live-channel"

/** How long the server takes to acknowledge a join. */
const JOIN_MS = 150

type Callback = (state: string, err?: Error) => void

class FakeChannel {
  state = "closed"
  private callback: Callback | null = null
  constructor(
    readonly name: string,
    private readonly server: FakeRealtime
  ) {}
  on() {
    if (this.state !== "closed") throw new Error("cannot add callbacks after subscribe()")
    return this
  }
  subscribe(cb: Callback) {
    if (this.state !== "closed") throw new Error("tried to subscribe multiple times")
    this.callback = cb
    this.state = "joining"
    this.server.joins.push(Date.now())
    setTimeout(() => {
      if (this.state !== "joining") return
      if (this.server.refuseJoins) {
        this.state = "errored"
        cb("CHANNEL_ERROR", new Error("Too many joins on this socket"))
        return
      }
      this.state = "joined"
      cb("SUBSCRIBED")
    }, JOIN_MS)
    return this
  }
  /** phoenix leave() with canPush false: the close hooks run right away. */
  leave() {
    this.state = "closed"
    this.callback?.("CLOSED")
  }
  /** The server drops the channel (an error, a deploy, a dead socket). */
  drop() {
    this.state = "errored"
    this.callback?.("CHANNEL_ERROR", new Error("dropped"))
  }
}

class FakeRealtime {
  channels: FakeChannel[] = []
  joins: number[] = []
  removes = 0
  refuseJoins = false
  channel(name: string) {
    const existing = this.channels.find((c) => c.name === name)
    if (existing) return existing
    const ch = new FakeChannel(name, this)
    this.channels.push(ch)
    return ch
  }
  removeChannel(ch: FakeChannel) {
    this.removes++
    // Before the first await, as in RealtimeClient.removeChannel.
    ch.leave()
    this.channels = this.channels.filter((c) => c !== ch)
    return Promise.resolve("ok")
  }
  get current() {
    return this.channels[this.channels.length - 1]
  }
}

function start(
  t: TestContext,
  opts: { resync?: () => Promise<void>; pollMs?: number } = {}
) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 })
  t.mock.method(console, "warn", () => {})
  const server = new FakeRealtime()
  let visible = true
  let listeners: { back: () => void; online: () => void; offline: () => void } | null = null
  const statuses: LiveStatus[] = []
  const resyncs: number[] = []
  const stop = startLiveChannel({
    client: server as unknown as Pick<SupabaseClient, "channel" | "removeChannel">,
    page: {
      visible: () => visible,
      listen(on) {
        listeners = on
        return () => {
          listeners = null
        }
      },
    },
    channel: "crm-inbox-alerts",
    table: "crm_interactions",
    handlers: () => ({
      onResync: async () => {
        resyncs.push(Date.now())
        await opts.resync?.()
      },
    }),
    setStatus: (s) => statuses.push(s),
    pollMs: opts.pollMs ?? 0,
  })
  t.after(stop)
  return {
    server,
    statuses,
    resyncs,
    stop,
    /** Moves the fake clock, letting promises settle along the way. */
    async advance(ms: number) {
      for (let done = 0; done < ms; done += 50) {
        t.mock.timers.tick(Math.min(50, ms - done))
        await new Promise((resolve) => setImmediate(resolve))
      }
    },
    back() {
      visible = true
      listeners?.back()
    },
    hide() {
      visible = false
    },
    online() {
      listeners?.online()
    },
    get listening() {
      return listeners !== null
    },
  }
}

test("after a reconnect the channel joins once and stays: no join and resync every second", async (t) => {
  const live = start(t)
  await live.advance(2_000)
  assert.equal(live.server.joins.length, 1)
  assert.equal(live.resyncs.length, 1)

  // The phone wakes up with the socket dead: the tab comes back.
  live.server.current.state = "errored"
  live.back()
  await live.advance(10_000)

  assert.equal(live.server.joins.length, 2, "one join for the reconnect, none after")
  assert.equal(live.server.removes, 1)
  assert.equal(live.server.channels.length, 1)
  assert.equal(live.server.current.state, "joined")
  assert.ok(live.resyncs.length <= 3, `resyncs: ${live.resyncs.length}`)
  assert.equal(live.statuses[live.statuses.length - 1], "live")

  // The network comes back too: still one more join only.
  live.online()
  await live.advance(10_000)
  assert.equal(live.server.joins.length, 3)
})

test("a real drop of the current channel reconnects, waiting longer each time", async (t) => {
  const live = start(t)
  await live.advance(1_000)
  live.server.refuseJoins = true
  live.server.current.drop()
  await live.advance(70_000)

  const gaps = live.server.joins.slice(1).map((at, i, all) => (i === 0 ? at - 1_000 : at - all[i - 1]))
  // 1 s, then 2, 4, 8, 16 s, each plus the refused join's JOIN_MS.
  assert.deepEqual(
    gaps.slice(0, 5).map((g) => Math.round(g / 1000)),
    [1, 2, 4, 8, 16]
  )
  assert.ok(gaps.every((g) => g <= MAX_BACKOFF_MS + JOIN_MS + 50))
  assert.equal(live.statuses.includes("offline"), true)
})

test("joined but dropped again soon: the wait keeps growing; joined STABLE_MS: it starts over", async (t) => {
  const live = start(t)
  await live.advance(1_000)

  // Joins that succeed but are dropped two seconds later, again and again.
  const dropSoon = async () => {
    await live.advance(2_000)
    live.server.current.drop()
  }
  const joinedAt = () => live.server.joins[live.server.joins.length - 1]
  await dropSoon() // wait 1 s
  await live.advance(1_000 + JOIN_MS)
  const second = joinedAt()
  await dropSoon() // wait 2 s
  await live.advance(2_000 + JOIN_MS)
  const third = joinedAt()
  await dropSoon() // wait 4 s, not 1 s
  await live.advance(4_000 + JOIN_MS)
  assert.ok(third - second >= 4_000, `between joins: ${third - second}`)
  assert.ok(joinedAt() - third >= 6_000, `between joins: ${joinedAt() - third}`)

  // Joined long enough: the next drop is retried after a second again.
  await live.advance(STABLE_MS + 1_000)
  const before = live.server.joins.length
  live.server.current.drop()
  await live.advance(1_000 + 50)
  assert.equal(live.server.joins.length, before + 1)
})

test("resyncs asked for close together run once now and once at the end of the gap", async (t) => {
  const live = start(t)
  await live.advance(1_000)
  assert.equal(live.resyncs.length, 1)

  // Focus and visibility both fire, twice, within a second.
  live.back()
  live.back()
  await live.advance(500)
  live.back()
  live.back()
  await live.advance(MIN_RESYNC_GAP_MS + 1_000)

  assert.equal(live.resyncs.length, 2, "the asks inside the gap become one, at its end")
  assert.ok(live.resyncs[1] - live.resyncs[0] >= MIN_RESYNC_GAP_MS)
  assert.equal(live.server.joins.length, 1, "a joined channel is not rejoined on focus")
})

test("a slow resync is not started twice, and one more pass follows it", async (t) => {
  let release: () => void = () => {}
  const live = start(t, {
    resync: () =>
      new Promise<void>((resolve) => {
        release = resolve
      }),
  })
  await live.advance(1_000)
  assert.equal(live.resyncs.length, 1)

  // Still running 20 s later, with the tab coming back several times.
  for (let i = 0; i < 4; i++) {
    live.back()
    await live.advance(5_000)
  }
  assert.equal(live.resyncs.length, 1, "never two at once")

  release()
  await live.advance(2_000)
  assert.equal(live.resyncs.length, 2, "the asks made meanwhile run once after it")
})

test("the safety poll resyncs only while the tab is visible", async (t) => {
  const live = start(t, { pollMs: 30_000 })
  await live.advance(1_000)
  await live.advance(30_000)
  assert.equal(live.resyncs.length, 2)
  live.hide()
  await live.advance(60_000)
  assert.equal(live.resyncs.length, 2)
})

test("stop removes the channel, and nothing joins or resyncs afterwards", async (t) => {
  const live = start(t, { pollMs: 30_000 })
  await live.advance(1_000)
  live.server.current.drop() // a reconnect is pending
  live.stop()
  assert.equal(live.listening, false)
  assert.equal(live.server.channels.length, 0)
  const joins = live.server.joins.length
  const resyncs = live.resyncs.length
  await live.advance(120_000)
  assert.equal(live.server.joins.length, joins)
  assert.equal(live.resyncs.length, resyncs)
})
