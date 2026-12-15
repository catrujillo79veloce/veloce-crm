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

/** Which keys (message or contact ids) came on screen, and when. */
export class ArrivalLog {
  private readonly at = new Map<string, number>()

  note(key: string, now = Date.now()) {
    this.noteAll([key], now)
  }

  noteAll(keys: Iterable<string>, now = Date.now()) {
    for (const key of Array.from(keys)) this.at.set(key, now)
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

type Comparable = Pick<
  Interaction,
  "direction" | "body" | "occurred_at" | "media_type" | "media_url"
>

/** An optimistic bubble and the stored message it became. */
export function sameMessage(a: Comparable, b: Comparable): boolean {
  return (
    a.direction === b.direction &&
    a.body === b.body &&
    // Photos and voice notes have an empty body. The send routes store the
    // file's link as it was sent, so two photos are told apart by it.
    (a.media_type ?? null) === (b.media_type ?? null) &&
    (a.media_url ?? null) === (b.media_url ?? null) &&
    Math.abs(time(a.occurred_at) - time(b.occurred_at)) < 30_000
  )
}

const isBubble = (m: Interaction) => m.id.startsWith("temp-")

/**
 * The rows among `rows` that stand for a bubble already on screen, one bubble
 * each, oldest first: the stored rows of sends already answered. They must
 * not hide the bubble of a later, equal message ("ok" twice).
 */
export function rowsForBubbles(onScreen: Interaction[], rows: Interaction[]): Set<string> {
  const bubbles = onScreen.filter(isBubble)
  const used = new Set<number>()
  const taken = new Set<string>()
  for (const row of rows) {
    const i = bubbles.findIndex((b, j) => !used.has(j) && sameMessage(b, row))
    if (i === -1) continue
    used.add(i)
    taken.add(row.id)
  }
  return taken
}

/**
 * The thread after realtime delivered a row. It takes the place of the oldest
 * bubble it stands for, and only that one: two equal messages sent in a row
 * ("ok" twice) each keep their bubble until their own row comes. A row a
 * reload already put on screen took its bubble's place then: a late event for
 * it leaves the others alone.
 */
export function addArrived(prev: Interaction[], row: Interaction): Interaction[] {
  if (prev.some((m) => m.id === row.id)) return prev
  const bubble = prev.findIndex((m) => isBubble(m) && sameMessage(m, row))
  const cleaned = bubble === -1 ? prev : [...prev.slice(0, bubble), ...prev.slice(bubble + 1)]
  return [...cleaned, row]
}

/**
 * The thread after the composer reports a sent message. A stored row (an
 * internal note) replaces the copy realtime brought, which lacks the author's
 * name. A bubble is left out when its own row is already on screen: a row
 * that came on screen (by realtime or a reload) after the send started
 * (`arrivedSinceSend`, without the rows that stood for an earlier bubble).
 * An equal message sent earlier does not count, or the second "ok" would not
 * show until its row came.
 */
export function addSent(
  prev: Interaction[],
  sent: Interaction,
  arrivedSinceSend: Set<string>
): Interaction[] {
  if (prev.some((m) => m.id === sent.id)) {
    return prev.map((m) => (m.id === sent.id ? sent : m))
  }
  if (
    isBubble(sent) &&
    prev.some((m) => !isBubble(m) && arrivedSinceSend.has(m.id) && sameMessage(m, sent))
  ) {
    return prev
  }
  return [...prev, sent]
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
      isBubble(m) &&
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
