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

export interface LiveChannelOptions {
  client: Pick<SupabaseClient, "channel" | "removeChannel">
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
}

export const MAX_BACKOFF_MS = 30_000
/** Joined this long without trouble: the next drop starts the backoff over. */
export const STABLE_MS = 30_000
/** At most one resync per gap; one asked for inside it runs at its end. */
export const MIN_RESYNC_GAP_MS = 5_000
/** While a resync is still running, how often to check before the next. */
const BUSY_RETRY_MS = 1_000

/** Starts the live subscription; returns the function that stops it. */
export function startLiveChannel(o: LiveChannelOptions): () => void {
  const { client, page } = o
  let channel: RealtimeChannel | null = null
  let retries = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let stableTimer: ReturnType<typeof setTimeout> | null = null
  let resyncTimer: ReturnType<typeof setTimeout> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let disposed = false
  let resyncing = false
  let lastResyncAt = Number.NEGATIVE_INFINITY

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

  function teardown() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    clearStable()
    // Forget the channel before removing it: removing closes it right away,
    // and that CLOSED is ours, not a drop (see the header).
    const old = channel
    channel = null
    if (old) {
      client.removeChannel(old).catch((e) => {
        console.warn(`[Realtime:${o.channel}] remove failed:`, e)
      })
    }
  }

  function scheduleReconnect() {
    if (disposed || reconnectTimer) return
    const delay = Math.min(1000 * 2 ** retries, MAX_BACKOFF_MS)
    retries++
    o.setStatus(retries > 2 ? "offline" : "reconnecting")
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delay)
  }

  function connect() {
    if (disposed) return
    teardown()

    const postgresConfig = {
      schema: "public",
      table: o.table,
      ...(o.filter ? { filter: o.filter } : {}),
    }

    const ch = client.channel(o.channel)
    channel = ch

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

    ch.subscribe((state, err) => {
      // Only the current channel speaks: one let go closes too.
      if (disposed || channel !== ch) return
      if (state === "SUBSCRIBED") {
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
        scheduleReconnect()
      }
    })
  }

  function onBack() {
    if (!page.visible()) return
    // Coming back from a locked phone: always re-pull, and if the socket
    // died while we were away, restart it now instead of waiting out the
    // backoff. A join already under way is left to finish (or time out).
    void resync()
    const state = channel?.state
    if (state !== "joined" && state !== "joining") {
      retries = 0
      connect()
    }
  }

  function onOnline() {
    retries = 0
    connect()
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

  return () => {
    disposed = true
    teardown()
    if (resyncTimer) clearTimeout(resyncTimer)
    if (pollTimer) clearInterval(pollTimer)
    unlisten()
  }
}
