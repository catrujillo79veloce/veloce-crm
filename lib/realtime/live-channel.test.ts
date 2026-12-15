// ---------------------------------------------------------------------------
// Tests for the live Realtime subscription (live-channel.ts, behind
// useLiveTable). The fake client copies what realtime-js 2.103 + phoenix 0.4
// do, including phoenix's own retries:
//   - channel(name) hands back an existing channel of that name;
//   - leaving closes a channel at once (canPush is already false), so its
//     subscribe callback hears CLOSED before removeChannel's first await;
//     removeChannel also closes the socket once no channel is left;
//   - pushes made while the socket is closed wait in its (unbounded) send
//     buffer and all go out when it opens;
//   - when the socket closes, every channel errors; phoenix reconnects the
//     socket (1, 2, 5, 10 s) and, when it opens, rejoins errored channels;
//   - with the socket up, a channel that errors (dropped, join refused, join
//     unanswered for 10 s) is rejoined by phoenix's timer (1, 2, 5, 10 s),
//     which starts over after every good join.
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
  BACK_REPEAT_MS,
  MAX_BACKOFF_MS,
  MIN_RESYNC_GAP_MS,
  STABLE_MS,
  startLiveChannel,
  type LiveStatus,
} from "@/lib/realtime/live-channel"

/** The socket's handshake. */
const OPEN_MS = 100
/** How long the server takes to answer a join. */
const JOIN_MS = 150
/** realtime-js's push timeout: a join with no answer by then is TIMED_OUT. */
const JOIN_TIMEOUT_MS = 10_000
/** With mode "dropAfterJoin", how long a joined channel lasts. */
const DROP_AFTER_MS = 300
/** phoenix's channel rejoin and realtime-js's socket reconnect waits. */
const phoenixRejoinMs = (tries: number) => [1_000, 2_000, 5_000][tries - 1] ?? 10_000
const socketReconnectMs = (tries: number) => [1_000, 2_000, 5_000, 10_000][tries - 1] ?? 10_000

type Callback = (state: string, err?: Error) => void
/** How the server answers joins. */
type Mode = "accept" | "refuse" | "silent" | "dropAfterJoin"

class FakeSocket {
  state: "closed" | "connecting" | "open" = "closed"
  /** Pushes waiting for the socket to open. */
  buffer: { what: string; send: () => void }[] = []
  private cleanClose = false
  private openTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTries = 0
  constructor(private readonly rt: FakeRealtime) {}

  isConnected() {
    return this.state === "open"
  }
  /** RealtimeClient.connect: nothing if open or opening. */
  connect() {
    if (this.state !== "closed") return
    this.cleanClose = false
    this.state = "connecting"
    this.rt.socketConnects++
    this.openTimer = setTimeout(() => {
      this.openTimer = null
      if (!this.rt.network) {
        this.state = "closed"
        this.closed()
        return
      }
      this.state = "open"
      this.reconnectTries = 0
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
      const queued = this.buffer
      this.buffer = []
      queued.forEach((p) => p.send())
      for (const ch of [...this.rt.channels]) ch.socketOpened()
    }, OPEN_MS)
  }
  push(what: string, send: () => void) {
    if (this.isConnected()) send()
    else this.buffer.push({ what, send })
  }
  /** The connection dies: the network went, or the server did. */
  drop() {
    if (this.state === "closed") return
    if (this.openTimer) clearTimeout(this.openTimer)
    this.openTimer = null
    this.state = "closed"
    this.closed()
  }
  /** A clean close: phoenix does not reconnect after it. */
  disconnect() {
    this.cleanClose = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.drop()
  }
  private closed() {
    for (const ch of [...this.rt.channels]) ch.socketFailed()
    if (this.cleanClose || this.reconnectTimer) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.reconnectTries++
      this.connect()
    }, socketReconnectMs(this.reconnectTries + 1))
  }
}

class FakeChannel {
  state = "closed"
  private callback: Callback | null = null
  private joinRef = 0
  private joinTimer: ReturnType<typeof setTimeout> | null = null
  private rejoinTimer: ReturnType<typeof setTimeout> | null = null
  private rejoinTries = 0
  constructor(
    readonly name: string,
    private readonly rt: FakeRealtime
  ) {}

  on() {
    if (this.state === "joining" || this.state === "joined") {
      throw new Error("cannot add callbacks after subscribe()")
    }
    return this
  }
  subscribe(cb: Callback) {
    if (!this.rt.socket.isConnected()) this.rt.socket.connect()
    if (this.state !== "closed") return this
    this.callback = cb
    this.join()
    return this
  }
  /** realtime-js unsubscribe → phoenix leave: closes at once. */
  unsubscribe() {
    this.resetRejoin()
    this.cancelJoin()
    this.state = "leaving"
    this.rt.socket.push("leave", () => this.rt.wire.push({ at: Date.now(), what: "leave" }))
    this.state = "closed"
    this.rt.forget(this)
    this.callback?.("CLOSED")
    return Promise.resolve("ok" as const)
  }
  teardown() {
    this.resetRejoin()
    this.cancelJoin()
  }
  /** The server drops the channel (phx_error). */
  drop() {
    if (this.state === "closed" || this.state === "leaving") return
    this.fail("CHANNEL_ERROR", new Error("dropped"))
  }

  /** The socket closed (triggerChanError) or errored. */
  socketFailed() {
    this.resetRejoin()
    if (this.state === "errored" || this.state === "leaving" || this.state === "closed") return
    this.fail("CHANNEL_ERROR")
  }
  /** The socket opened: errored channels rejoin. */
  socketOpened() {
    this.resetRejoin()
    if (this.state === "errored") this.join()
  }

  /** phoenix rejoin(): one join push, sent now or when the socket opens. */
  private join() {
    this.state = "joining"
    const ref = ++this.joinRef
    this.joinTimer = setTimeout(() => this.timedOut(ref), JOIN_TIMEOUT_MS)
    this.rt.socket.push("join", () => {
      this.rt.joins.push(Date.now())
      this.rt.wire.push({ at: Date.now(), what: "join" })
      setTimeout(() => this.answer(ref), JOIN_MS)
    })
  }
  private answer(ref: number) {
    if (ref !== this.joinRef || this.state !== "joining" || !this.rt.socket.isConnected()) return
    if (this.rt.mode === "silent") return
    this.cancelJoin()
    if (this.rt.mode === "refuse") {
      this.state = "errored"
      if (this.rt.socket.isConnected()) this.scheduleRejoin()
      this.callback?.("CHANNEL_ERROR", new Error("Too many joins on this socket"))
      return
    }
    this.state = "joined"
    this.resetRejoin()
    this.callback?.("SUBSCRIBED")
    if (this.rt.mode === "dropAfterJoin") {
      setTimeout(() => {
        if (this.joinRef === ref && this.state === "joined") this.drop()
      }, DROP_AFTER_MS)
    }
  }
  private timedOut(ref: number) {
    if (ref !== this.joinRef || this.state !== "joining") return
    this.joinTimer = null
    this.rt.socket.push("leave", () => this.rt.wire.push({ at: Date.now(), what: "leave" }))
    this.state = "errored"
    this.joinRef++
    if (this.rt.socket.isConnected()) this.scheduleRejoin()
    this.callback?.("TIMED_OUT")
  }
  private fail(state: string, err?: Error) {
    this.cancelJoin()
    this.joinRef++
    this.state = "errored"
    if (this.rt.socket.isConnected()) this.scheduleRejoin()
    this.callback?.(state, err)
  }
  private cancelJoin() {
    if (this.joinTimer) clearTimeout(this.joinTimer)
    this.joinTimer = null
  }
  /** phoenix Timer.scheduleTimeout: the wait grows when it fires. */
  private scheduleRejoin() {
    if (this.rejoinTimer) clearTimeout(this.rejoinTimer)
    this.rejoinTimer = setTimeout(() => {
      this.rejoinTimer = null
      this.rejoinTries++
      if (this.rt.socket.isConnected() && this.state === "errored") this.join()
    }, phoenixRejoinMs(this.rejoinTries + 1))
  }
  private resetRejoin() {
    if (this.rejoinTimer) clearTimeout(this.rejoinTimer)
    this.rejoinTimer = null
    this.rejoinTries = 0
  }
}

class FakeRealtime {
  channels: FakeChannel[] = []
  /** Joins that reached the server, by time. */
  joins: number[] = []
  /** Everything that reached the server. */
  wire: { at: number; what: string }[] = []
  removes = 0
  socketConnects = 0
  mode: Mode = "accept"
  network = true
  readonly socket = new FakeSocket(this)

  channel(name: string) {
    const existing = this.channels.find((c) => c.name === name)
    if (existing) return existing
    const ch = new FakeChannel(name, this)
    this.channels.push(ch)
    return ch
  }
  /** RealtimeClient.removeChannel. */
  async removeChannel(ch: FakeChannel) {
    this.removes++
    const status = await ch.unsubscribe()
    if (status === "ok") ch.teardown()
    if (this.channels.length === 0) this.socket.disconnect()
    return status
  }
  /** RealtimeClient._remove: by topic. */
  forget(ch: FakeChannel) {
    this.channels = this.channels.filter((c) => c.name !== ch.name)
  }
  get current() {
    return this.channels[this.channels.length - 1]
  }
  /** Joins queued in the socket's buffer. */
  get queuedJoins() {
    return this.socket.buffer.filter((p) => p.what === "join").length
  }
}

function start(
  t: TestContext,
  opts: { resync?: () => Promise<void>; pollMs?: number; mode?: Mode; random?: () => number } = {}
) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 })
  t.mock.method(console, "warn", () => {})
  const server = new FakeRealtime()
  if (opts.mode) server.mode = opts.mode
  let visible = true
  let listeners: { back: () => void; online: () => void; offline: () => void } | null = null
  const statuses: LiveStatus[] = []
  const resyncs: number[] = []
  const live = startLiveChannel({
    client: server as unknown as Pick<SupabaseClient, "channel" | "removeChannel">,
    socket: server.socket,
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
    // No jitter unless a test asks for it: the waits below are exact.
    random: opts.random ?? (() => 0.5),
  })
  t.after(live.stop)
  return {
    server,
    statuses,
    resyncs,
    stop: live.stop,
    requestResync: live.requestResync,
    get status() {
      return statuses[statuses.length - 1]
    },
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
    offline() {
      listeners?.offline()
    },
    get listening() {
      return listeners !== null
    },
  }
}

/** The most joins that reached the server in the same millisecond. */
function biggestBurst(joins: number[]) {
  const per = new Map<number, number>()
  for (const at of joins) per.set(at, (per.get(at) ?? 0) + 1)
  return Math.max(0, ...Array.from(per.values()))
}

test("after a reconnect the channel joins once and stays: no join and resync every second", async (t) => {
  const live = start(t)
  await live.advance(2_000)
  assert.equal(live.server.joins.length, 1)
  assert.equal(live.resyncs.length, 1)

  // The phone locks, the socket dies and comes back with the network.
  live.hide()
  live.server.socket.drop()
  await live.advance(20_000)
  live.back()
  await live.advance(10_000)

  assert.equal(live.server.joins.length, 2, "one join for the reconnect, none after")
  assert.equal(live.server.channels.length, 1)
  assert.equal(live.server.current.state, "joined")
  assert.ok(live.resyncs.length <= 3, `resyncs: ${live.resyncs.length}`)
  assert.equal(live.status, "live")

  // The network event comes too, with the channel joined: no rejoin.
  live.offline()
  live.online()
  await live.advance(10_000)
  assert.equal(live.server.joins.length, 2)
  assert.equal(live.status, "live")
})

test("a real drop of the current channel reconnects, waiting longer each time", async (t) => {
  const live = start(t)
  await live.advance(1_000)
  live.server.mode = "refuse"
  live.server.current.drop()
  await live.advance(70_000)

  const gaps = live.server.joins.slice(1).map((at, i, all) => (i === 0 ? at - 1_000 : at - all[i - 1]))
  // 1 s, then 2, 4, 8, 16 s, each plus the refused join's JOIN_MS; phoenix's
  // own rejoin (1 s after every refusal) adds none.
  assert.deepEqual(
    gaps.map((g) => Math.round(g / 1000)),
    [1, 2, 4, 8, 16, 30]
  )
  assert.ok(gaps.every((g) => g <= MAX_BACKOFF_MS + JOIN_MS + 50))
  assert.equal(live.statuses.includes("offline"), true)
  assert.equal(live.server.socketConnects, 1, "letting the channel go kept the socket open")
})

for (const [random, factor] of [
  [0, 0.8],
  [1, 1.2],
] as const) {
  test(`the backoff has ±20 % jitter: every wait × ${factor}, the 30 s cap included`, async (t) => {
    // So channels (and phones) that failed together do not come back together.
    const live = start(t, { random: () => random, mode: "refuse" })
    await live.advance(120_000)
    const { joins } = live.server
    // Each join is refused JOIN_MS after it reached the server; then the wait.
    const waits = joins.slice(1).map((at, i) => at - joins[i] - JOIN_MS)
    assert.ok(waits.length >= 7, `waits: ${waits.length}`)
    assert.deepEqual(
      waits,
      [1, 2, 4, 8, 16, 30, 30, 30].slice(0, waits.length).map((s) => Math.round(s * 1000 * factor))
    )
  })
}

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

test("the server drops every channel right after the join: phoenix's rejoin no longer runs one a second", async (t) => {
  const live = start(t, { mode: "dropAfterJoin" })
  await live.advance(60_000)
  // Ours alone: joins at 0.1, 1.55, 4, 8.45, 16.9 and 33.35 s. With phoenix's
  // rejoin left running it was one about every 1.3 s (45 a minute).
  assert.ok(live.server.joins.length <= 7, `joins: ${live.server.joins.length}`)
  assert.ok(live.resyncs.length <= 7, `resyncs: ${live.resyncs.length}`)
})

test("a join the server never answers: let go at the timeout, retried on the backoff only", async (t) => {
  const live = start(t, { mode: "silent" })
  await live.advance(60_000)
  // 0.1, 11.1, 23.1, 37.1 and 55.1 s; phoenix's rejoin 1 s after each
  // timeout would have doubled them.
  assert.equal(live.server.joins.length, 5)
  assert.notEqual(live.status, "live")
})

test("the socket down for minutes: the channel waits for it and rejoins once, no pile of joins", async (t) => {
  const live = start(t)
  await live.advance(1_000)
  const channel = live.server.current

  live.server.network = false
  live.server.socket.drop()
  await live.advance(150_000)
  assert.equal(live.server.joins.length, 1, "nothing reached the server")
  assert.equal(live.server.queuedJoins, 0, "no joins waiting in the socket's buffer")
  assert.equal(live.status, "offline")

  live.server.network = true
  await live.advance(15_000)
  assert.equal(live.server.joins.length, 2, "one rejoin when the socket opened")
  assert.equal(biggestBurst(live.server.joins), 1)
  assert.equal(live.server.current, channel, "the same channel, rejoined by phoenix")
  assert.equal(live.server.removes, 0)
  assert.equal(live.status, "live")
})

test("phoenix gets the channel back first: the pending reconnect does not tear it down", async (t) => {
  const live = start(t)
  await live.advance(1_000)
  const channel = live.server.current

  // A blip: the socket reconnects by itself a second later.
  live.server.socket.drop()
  await live.advance(40_000)
  assert.equal(live.server.joins.length, 2)
  assert.equal(live.server.current, channel)
  assert.equal(live.server.removes, 0)
  assert.equal(live.status, "live")
})

test("back with the socket still down: it is opened now, not after the backoff", async (t) => {
  const live = start(t)
  await live.advance(1_000)
  live.hide()
  live.server.network = false
  live.server.socket.drop()
  await live.advance(60_000)

  live.server.network = true
  live.back()
  await live.advance(OPEN_MS + JOIN_MS + 100)
  assert.equal(live.server.current.state, "joined")
  assert.equal(live.status, "live")
  assert.equal(live.server.removes, 0, "the waiting channel rejoined, no new one")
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

test("visibilitychange and focus together count as one return", async (t) => {
  const live = start(t)
  await live.advance(10_000)
  assert.equal(live.resyncs.length, 1)

  live.back()
  await live.advance(10)
  live.back()
  await live.advance(MIN_RESYNC_GAP_MS + 1_000)
  assert.equal(live.resyncs.length, 2, "one resync, no second pass for the twin event")

  await live.advance(BACK_REPEAT_MS)
  live.back()
  await live.advance(100)
  assert.equal(live.resyncs.length, 3, "a later return still counts")
})

test("requestResync goes through the same gap", async (t) => {
  const live = start(t)
  await live.advance(10_000)
  for (let i = 0; i < 5; i++) live.requestResync()
  await live.advance(MIN_RESYNC_GAP_MS + 1_000)
  assert.equal(live.resyncs.length, 3, "the first, one now, one at the end of the gap")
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

test("stop while the socket is down: no reconnect, no join afterwards", async (t) => {
  const live = start(t)
  await live.advance(1_000)
  live.server.network = false
  live.server.socket.drop()
  await live.advance(5_000)
  live.stop()
  live.server.network = true
  const joins = live.server.joins.length
  await live.advance(60_000)
  assert.equal(live.server.channels.length, 0)
  assert.equal(live.server.joins.length, joins)
})
