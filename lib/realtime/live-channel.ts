// ---------------------------------------------------------------------------
// The Realtime subscription behind useLiveTable, without React or the DOM,
// so it can be tested with a fake client and fake timers.
//
// It adds to a plain `.subscribe()` what real life needs:
//   1. status handling + exponential-backoff reconnect
//   2. a resync callback on every (re)connect, tab focus and network
//      recovery, so gaps are backfilled from the server, not guessed
//   3. a slow safety poll while the tab is visible, so even a permanently
//      broken websocket degrades to "a few seconds late" instead of "frozen"
//
// The night of 14 December it held the database down. Removing a channel
// closes it at once, and its CLOSED read as a drop: a reconnect a second
// later removed the next channel, which closed, and so on. SUBSCRIBED reset
// the backoff each time, so it never slowed down: one join and one resync
// (a server action through the middleware plus the unread count) a second,
// per channel, from any phone that came back with the CRM open. So:
//   - only the current channel's statuses count (one let go also closes);
//   - the backoff starts over only after STABLE_MS joined;
//   - resyncs are at least MIN_RESYNC_GAP_MS apart (a call inside the gap
//     runs once at its end, so a reconnect's backfill is not lost).
//
// phoenix (under realtime-js) also retries on its own, and the two must not
// pile up:
//   - With the socket down, every channel errors and phoenix rejoins it when
//     the socket opens again. A new channel then would only queue one more
//     join in the socket's unbounded send buffer, all of them sent together
//     on reconnect: the channel is kept, and the socket nudged.
//   - With the socket up, a channel that fails (dropped by the server, join
//     refused or unanswered) is rejoined by phoenix's own timer, which starts
//     over at a second after every good join and ignores our backoff: the
//     channel is let go at once, and only the backoff brings it back.
//   - Whoever gets it back, SUBSCRIBED cancels the other attempt.
// ---------------------------------------------------------------------------

import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js"

export type LiveStatus = "connecting" | "live" | "reconnecting" | "offline"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>

export interface LiveHandlers {
  onInsert?: (row: Row) => void
  onUpdate?: (row: Row) => void
  /** Refetch authoritative state from the server. Must be idempotent. */
  onResync?: () => void | Promise<void>
}

/** The page around the channel: the browser's, or a test's. */
export interface LivePage {
  /** Whether the tab is on screen. */
  visible(): boolean
  /** Subscribes to the page's events; returns the unsubscribe. */
  listen(on: { back: () => void; online: () => void; offline: () => void }): () => void
}

/** The client's websocket (`client.realtime`). */
export interface LiveSocket {
  /** Whether it is open. */
  isConnected(): boolean
  /** Opens it, unless it is open, opening or closing. */
  connect(): void
}

export interface LiveChannelOptions {
  client: Pick<SupabaseClient, "channel" | "removeChannel">
  socket: LiveSocket
  page: LivePage
  /** Unique channel name. Two components must not share one. */
  channel: string
  table: string
  /** Postgres filter, e.g. `contact_id=eq.${id}` */
  filter?: string
  /** The latest handlers (read on each event, so new closures need no resubscribe). */
  handlers: () => LiveHandlers
  setStatus: (status: LiveStatus) => void
  /** Safety poll interval while visible. 0 disables it. */
  pollMs: number
  /** For the backoff's jitter; tests pass a fixed one. */
  random?: () => number
}

export interface LiveChannel {
  /** Removes the channel and stops every timer. */
  stop(): void
  /** A resync through the same gap as the others (see MIN_RESYNC_GAP_MS). */
  requestResync(): void
}

/** The longest wait before the jitter (with it, 24–36 s). */
export const MAX_BACKOFF_MS = 30_000
/** Joined this long without trouble: the next drop starts the backoff over. */
export const STABLE_MS = 30_000
/** At most one resync per gap; one asked for inside it runs at its end. */
export const MIN_RESYNC_GAP_MS = 5_000
/** visibilitychange and focus arrive together: one "back" per this long. */
export const BACK_REPEAT_MS = 1_000
/** While a resync is still running, how often to check before the next. */
const BUSY_RETRY_MS = 1_000

/** Starts the live subscription. */
export function startLiveChannel(o: LiveChannelOptions): LiveChannel {
  const { client, socket, page } = o
  let channel: RealtimeChannel | null = null
  let retries = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let stableTimer: ReturnType<typeof setTimeout> | null = null
  let resyncTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let disposed = false
  let resyncing = false
  let lastResyncAt = Number.NEGATIVE_INFINITY
  let lastBackAt = Number.NEGATIVE_INFINITY

  async function resync() {
    const run = o.handlers().onResync
    if (disposed || !run) return
    const wait = lastResyncAt + MIN_RESYNC_GAP_MS - Date.now()
    if (resyncing || wait > 0) {
      // Throttled, not dropped: one more pass once the gap is over.
      if (!resyncTimer) {
        resyncTimer = setTimeout(() => {
          resyncTimer = null
          void resync()
        }, Math.max(wait, BUSY_RETRY_MS))
      }
      return
    }
    resyncing = true
    lastResyncAt = Date.now()
    try {
      await run()
    } catch (e) {
      console.error(`[Realtime:${o.channel}] resync failed:`, e)
    } finally {
      resyncing = false
    }
  }

  function clearStable() {
    if (stableTimer) {
      clearTimeout(stableTimer)
      stableTimer = null
    }
  }

  function cancelReconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  /**
   * Lets the current channel go. It is forgotten before it leaves: leaving
   * closes it right away, and that CLOSED is ours, not a drop (see the header).
   */
  function release(how: "remove" | "leave") {
    clearStable()
    const old = channel
    channel = null
    if (!old) return
    const warn = (e: unknown) => console.warn(`[Realtime:${o.channel}] remove failed:`, e)
    if (how === "remove") {
      // Also closes the socket when it was the client's last channel.
      client.removeChannel(old).catch(warn)
    } else {
      // Keeps the socket open for the next join, even if no other channel uses it.
      old
        .unsubscribe()
        .then((status) => {
          if (status === "ok") old.teardown()
        })
        .catch(warn)
    }
  }

  function scheduleReconnect() {
    if (disposed || reconnectTimer) return
    // ±20 %: channels (and phones) that failed together do not all come back
    // in the same millisecond.
    const jitter = 0.8 + 0.4 * (o.random ?? Math.random)()
    const delay = Math.round(Math.min(1000 * 2 ** retries, MAX_BACKOFF_MS) * jitter)
    retries++
    o.setStatus(retries > 2 ? "offline" : "reconnecting")
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      tryAgain()
    }, delay)
  }

  /** The backoff is over: bring the channel back. */
  function tryAgain() {
    if (disposed) return
    if (channel) {
      // A join is under way (phoenix's, or ours): its answer, or its
      // timeout, says what comes next.
      if (channel.state === "joining" || channel.state === "joined") return
      if (!socket.isConnected()) {
        // phoenix rejoins this channel when the socket opens. Make sure it is
        // opening (a clean close, or a hidden tab, stops phoenix trying), and
        // look again after the next wait.
        socket.connect()
        scheduleReconnect()
        return
      }
    }
    connect()
  }

  function connect() {
    if (disposed) return
    cancelReconnect()
    if (channel) {
      o.setStatus("reconnecting")
      release("remove")
    }

    const postgresConfig = {
      schema: "public",
      table: o.table,
      ...(o.filter ? { filter: o.filter } : {}),
    }

    const ch = client.channel(o.channel)

    ch.on(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      "postgres_changes" as any,
      { event: "INSERT", ...postgresConfig },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (payload: any) => o.handlers().onInsert?.(payload.new as Row)
    )

    if (o.handlers().onUpdate) {
      ch.on(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        "postgres_changes" as any,
        { event: "UPDATE", ...postgresConfig },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (payload: any) => o.handlers().onUpdate?.(payload.new as Row)
      )
    }

    // Ours from here on, before subscribe can answer.
    channel = ch
    ch.subscribe((state, err) => {
      // Only the current channel speaks: one let go closes too.
      if (disposed || channel !== ch) return
      if (state === "SUBSCRIBED") {
        // Back, by our join or by phoenix's rejoin: no second attempt.
        cancelReconnect()
        o.setStatus("live")
        clearStable()
        stableTimer = setTimeout(() => {
          stableTimer = null
          retries = 0
        }, STABLE_MS)
        // Backfill whatever landed while we were disconnected.
        void resync()
        return
      }
      if (state === "CHANNEL_ERROR" || state === "TIMED_OUT" || state === "CLOSED") {
        if (err) console.warn(`[Realtime:${o.channel}] ${state}:`, err.message)
        clearStable()
        if (state !== "CLOSED" && !socket.isConnected()) {
          // The socket is down: keep the channel, phoenix rejoins it when
          // the socket opens (see the header).
          scheduleReconnect()
          return
        }
        // The socket is up: let the channel go now, so phoenix's own rejoin
        // timer stops and only the backoff brings it back.
        release("leave")
        scheduleReconnect()
      }
    })
  }

  /** The user, or the network, says now: skip the rest of the backoff. */
  function retryNow() {
    retries = 0
    if (channel && !socket.isConnected()) {
      // It rejoins once the socket opens: open it, and look again in a second.
      cancelReconnect()
      socket.connect()
      scheduleReconnect()
      return
    }
    // A join already under way is left to finish (or time out).
    if (channel?.state === "joining") return
    connect()
  }

  function onBack() {
    if (!page.visible()) return
    const now = Date.now()
    if (now - lastBackAt < BACK_REPEAT_MS) return
    lastBackAt = now
    // Coming back from a locked phone: always re-pull, and if the channel is
    // not live, try again now instead of waiting out the backoff.
    void resync()
    if (channel?.state !== "joined") retryNow()
  }

  function onOnline() {
    if (channel?.state === "joined" && socket.isConnected()) {
      // The channel came through: just undo "offline" and re-pull.
      o.setStatus("live")
      void resync()
      return
    }
    retryNow()
  }

  function onOffline() {
    o.setStatus("offline")
  }

  connect()
  const unlisten = page.listen({ back: onBack, online: onOnline, offline: onOffline })

  if (o.pollMs > 0) {
    pollTimer = setInterval(() => {
      if (page.visible()) void resync()
    }, o.pollMs)
  }

  return {
    stop() {
      disposed = true
      cancelReconnect()
      release("remove")
      if (resyncTimer) clearTimeout(resyncTimer)
      if (pollTimer) clearInterval(pollTimer)
      unlisten()
    },
    requestResync() {
      void resync()
    },
  }
}
