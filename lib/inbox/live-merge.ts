// ---------------------------------------------------------------------------
// Putting a fresh read from the server together with what realtime delivered
// while that read was in flight.
//
// A resync replaces the list (or the thread) with the server's snapshot. A
// row that arrives over realtime during the query is not in the snapshot, so
// replacing blindly made it vanish until the next resync (up to 30 s): a
// customer's new message gone from the open chat, or the list showing the
// message before it. Here the rows realtime delivered since the read started
// survive it. Pure functions, so they are tested without React.
// ---------------------------------------------------------------------------

import type { Interaction } from "@/lib/types"
import type { ConversationSummary } from "./shared"

/** How long an arrival is remembered: far longer than any read takes. */
const ARRIVAL_MEMORY_MS = 120_000

/** Which keys (message or contact ids) realtime delivered, and when. */
export class ArrivalLog {
  private readonly at = new Map<string, number>()

  note(key: string, now = Date.now()) {
    this.at.set(key, now)
    this.at.forEach((t, k) => {
      if (now - t > ARRIVAL_MEMORY_MS) this.at.delete(k)
    })
  }

  /** The keys delivered at or after `start`. */
  since(start: number): Set<string> {
    const keys = new Set<string>()
    this.at.forEach((t, k) => {
      if (t >= start) keys.add(k)
    })
    return keys
  }
}

const time = (iso: string) => new Date(iso).getTime()

/** An optimistic bubble and the stored message it became. */
export function sameMessage(
  a: Pick<Interaction, "direction" | "body" | "occurred_at">,
  b: Pick<Interaction, "direction" | "body" | "occurred_at">
): boolean {
  return (
    a.direction === b.direction &&
    a.body === b.body &&
    Math.abs(time(a.occurred_at) - time(b.occurred_at)) < 30_000
  )
}

/**
 * The thread after a reload: the server's rows (chronological), then the
 * messages realtime delivered during the read that the read missed, then the
 * optimistic bubbles the server has not caught up with.
 */
export function mergeThread(
  prev: Interaction[],
  rows: Interaction[],
  arrivedDuringRead: Set<string>
): Interaction[] {
  const inRows = new Set(rows.map((r) => r.id))
  const arrived = prev
    .filter((m) => arrivedDuringRead.has(m.id) && !inRows.has(m.id))
    .sort((a, b) => time(a.occurred_at) - time(b.occurred_at))
  const pending = prev.filter(
    (m) =>
      m.id.startsWith("temp-") &&
      !rows.some((r) => sameMessage(r, m)) &&
      !arrived.some((r) => sameMessage(r, m))
  )
  return [...rows, ...arrived, ...pending]
}

/**
 * The conversation list after a refresh, newest first. A conversation that
 * realtime moved during the read keeps the newer last message (and the larger
 * unread count) it had on screen; the one open on screen stays read.
 */
export function mergeConversations(
  prev: ConversationSummary[],
  fresh: ConversationSummary[],
  arrivedDuringRead: Set<string>,
  openId: string | null
): ConversationSummary[] {
  const shown = new Map(prev.map((c) => [c.contact.id, c]))
  const merged = fresh.map((c) => {
    const old = arrivedDuringRead.has(c.contact.id) ? shown.get(c.contact.id) : undefined
    // WhatsApp stamps whole seconds: two messages of the same second tie, and
    // the one on screen is the one realtime brought last.
    const keepOld =
      old !== undefined &&
      (time(old.lastInteraction.occurred_at) > time(c.lastInteraction.occurred_at) ||
        (time(old.lastInteraction.occurred_at) === time(c.lastInteraction.occurred_at) &&
          old.lastInteraction.id !== c.lastInteraction.id))
    const next = keepOld
      ? {
          ...c,
          lastInteraction: old.lastInteraction,
          unreadCount: Math.max(c.unreadCount, old.unreadCount),
        }
      : c
    return next.contact.id === openId ? { ...next, unreadCount: 0 } : next
  })
  // Stable: the server's order stands except for the conversations moved up.
  return merged.sort(
    (a, b) => time(b.lastInteraction.occurred_at) - time(a.lastInteraction.occurred_at)
  )
}
