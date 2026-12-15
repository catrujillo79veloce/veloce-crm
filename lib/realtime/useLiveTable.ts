"use client"

// ---------------------------------------------------------------------------
// useLiveTable — a Supabase Realtime subscription that survives real life.
//
// The plain `.subscribe()` call the CRM used before had no failure handling:
// when the websocket dropped (phone screen off, wifi → data, laptop sleep,
// Supabase redeploy) the channel closed silently and the UI simply stopped
// updating. The logic that fixes it (reconnect with backoff, resync on every
// reconnect and tab focus, a safety poll) lives in live-channel.ts, where it
// is tested; this hook binds it to React and the browser.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState } from "react"
import { createClient } from "@/lib/supabase/client"
import {
  startLiveChannel,
  type LivePage,
  type LiveStatus,
  type Row,
} from "@/lib/realtime/live-channel"

export type { LiveStatus } from "@/lib/realtime/live-channel"

interface Options {
  /** Unique channel name. Two components must not share one. */
  channel: string
  table: string
  /** Postgres filter, e.g. `contact_id=eq.${id}` */
  filter?: string
  onInsert?: (row: Row) => void
  onUpdate?: (row: Row) => void
  /**
   * Refetch authoritative state from the server. Called on every successful
   * (re)connect, when the tab regains focus, when the network comes back, and
   * on the safety poll; at most once per 5 s. Must be idempotent. Return the
   * promise, so a slow refetch is not started twice.
   */
  onResync?: () => void | Promise<void>
  /** Safety poll interval while visible. 0 disables it. Default 45s. */
  pollMs?: number
  enabled?: boolean
}

const browserPage: LivePage = {
  visible: () => document.visibilityState === "visible",
  listen({ back, online, offline }) {
    document.addEventListener("visibilitychange", back)
    window.addEventListener("focus", back)
    window.addEventListener("online", online)
    window.addEventListener("offline", offline)
    return () => {
      document.removeEventListener("visibilitychange", back)
      window.removeEventListener("focus", back)
      window.removeEventListener("online", online)
      window.removeEventListener("offline", offline)
    }
  },
}

export function useLiveTable({
  channel,
  table,
  filter,
  onInsert,
  onUpdate,
  onResync,
  pollMs = 45_000,
  enabled = true,
}: Options): LiveStatus {
  const [status, setStatus] = useState<LiveStatus>("connecting")

  // Handlers live in a ref so the subscription is never torn down just
  // because a parent re-rendered with new closures.
  const handlersRef = useRef({ onInsert, onUpdate, onResync })
  handlersRef.current = { onInsert, onUpdate, onResync }

  useEffect(() => {
    if (!enabled) return
    return startLiveChannel({
      client: createClient(),
      page: browserPage,
      channel,
      table,
      filter,
      handlers: () => handlersRef.current,
      setStatus,
      pollMs,
    })
    // Re-subscribe only when the identity of the subscription changes.
  }, [channel, table, filter, pollMs, enabled])

  return status
}
