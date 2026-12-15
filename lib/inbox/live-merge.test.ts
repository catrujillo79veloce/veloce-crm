// Tests for live-merge.ts: a resync's snapshot keeps what realtime
// delivered while it was being read.
//
//   npm test

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  ArrivalLog,
  addArrived,
  addSent,
  mergeConversations,
  mergeThread,
  sameMessage,
} from "@/lib/inbox/live-merge"
import type { ConversationSummary } from "@/lib/inbox/shared"
import type { Contact, Interaction } from "@/lib/types"

const at = (s: number) => new Date(Date.UTC(2026, 11, 15, 12, 0, s)).toISOString()

function msg(id: string, s: number, extra: Partial<Interaction> = {}): Interaction {
  return {
    id,
    contact_id: "c1",
    type: "whatsapp_message",
    direction: "inbound",
    body: `m-${id}`,
    occurred_at: at(s),
    ...extra,
  } as Interaction
}

function conv(id: string, s: number, unread = 0): ConversationSummary {
  return {
    contact: { id, first_name: id } as Contact,
    lastInteraction: msg(`last-${id}-${s}`, s, { contact_id: id }),
    unreadCount: unread,
  }
}

test("ArrivalLog: since() returns what came at or after the start, and forgets old ones", () => {
  const log = new ArrivalLog()
  log.note("a", 1_000)
  log.note("b", 2_000)
  assert.deepEqual(Array.from(log.since(1_500)), ["b"])
  assert.deepEqual(Array.from(log.since(1_000)).sort(), ["a", "b"])
  log.note("c", 200_000)
  assert.deepEqual(Array.from(log.since(0)).sort(), ["c"], "two minutes later the others are gone")
})

test("mergeThread: a message realtime delivered during the read stays", () => {
  const prev = [msg("1", 1), msg("2", 2), msg("3", 3)]
  const rows = [msg("1", 1), msg("2", 2)] // read before 3 was saved
  assert.deepEqual(
    mergeThread(prev, rows, new Set(["3"])).map((m) => m.id),
    ["1", "2", "3"]
  )
})

test("mergeThread: one stamped earlier than the newest row still stays, after the snapshot", () => {
  // A customer's message whose provider timestamp is older than the bot
  // reply already in the snapshot. It stays where the live insert put it, at
  // the end; the next reload puts it in its place.
  const prev = [msg("1", 1), msg("5", 5), msg("late", 3)]
  const rows = [msg("1", 1), msg("5", 5)]
  assert.deepEqual(
    mergeThread(prev, rows, new Set(["late"])).map((m) => m.id),
    ["1", "5", "late"]
  )
})

test("mergeThread: what was not delivered during the read follows the snapshot", () => {
  // "old" was on screen but is no longer in the read (moved, or out of the
  // 200): the server's view wins for anything realtime did not just bring.
  const prev = [msg("old", 0), msg("1", 1)]
  const rows = [msg("1", 1), msg("2", 2)]
  assert.deepEqual(mergeThread(prev, rows, new Set()).map((m) => m.id), ["1", "2"])
  assert.deepEqual(
    mergeThread(prev, rows, new Set(["1"])).map((m) => m.id),
    ["1", "2"],
    "a delivered row the read has is not doubled"
  )
})

test("mergeThread: optimistic bubbles stay until a stored message matches them", () => {
  const bubble = msg("temp-1", 10, { direction: "outbound", body: "hola" })
  const stored = msg("s1", 11, { direction: "outbound", body: "hola" })
  assert.deepEqual(
    mergeThread([msg("1", 1), bubble], [msg("1", 1)], new Set()).map((m) => m.id),
    ["1", "temp-1"]
  )
  assert.deepEqual(
    mergeThread([msg("1", 1), bubble], [msg("1", 1), stored], new Set()).map((m) => m.id),
    ["1", "s1"]
  )
  assert.deepEqual(
    mergeThread([msg("1", 1), stored, bubble], [msg("1", 1)], new Set(["s1"])).map((m) => m.id),
    ["1", "s1"],
    "matched by a message realtime delivered"
  )
})

// Two photos sent without text: same direction, same empty body.
const photo = (id: string, s: number) =>
  msg(id, s, { direction: "outbound", body: "", media_type: "image", media_url: `u-${id}` })

test("sameMessage: a photo and a voice note, both without text, are not the same", () => {
  const voice = msg("v", 10, { direction: "outbound", body: "", media_type: "audio" })
  assert.equal(sameMessage(photo("p", 10), voice), false)
  assert.equal(sameMessage(photo("p", 10), photo("q", 12)), true)
  assert.equal(
    sameMessage(
      msg("a", 10, { body: "hola", media_type: null }),
      msg("b", 10, { body: "hola", media_type: undefined })
    ),
    true,
    "a text bubble (null) and its row without the field"
  )
})

test("addSent: the bubble is left out when its own row came during the send", () => {
  const row = photo("r1", 11)
  const thread = addSent([msg("1", 1), row], photo("temp-1", 12), new Set(["r1"]))
  assert.deepEqual(thread.map((m) => m.id), ["1", "r1"])
})

test("addSent: an equal message sent earlier does not hide the second one's bubble", () => {
  // r1 (first photo) came before the second send started: the second photo's
  // bubble shows at once, not when its row comes.
  const thread = addSent([photo("r1", 1)], photo("temp-2", 10), new Set())
  assert.deepEqual(thread.map((m) => m.id), ["r1", "temp-2"])
  // Its row arrives: it takes the bubble's place.
  assert.deepEqual(addArrived(thread, photo("r2", 11)).map((m) => m.id), ["r1", "r2"])
})

test("addSent: a stored row (a note) replaces the copy realtime brought without the author", () => {
  const live = msg("n1", 5, { type: "note", body: "nota" })
  const withAuthor = { ...live, team_member: { full_name: "Ana" } } as Interaction
  const thread = addSent([msg("1", 1), live], withAuthor, new Set(["n1"]))
  assert.equal(thread.length, 2)
  assert.equal((thread[1] as Interaction & { team_member?: { full_name: string } }).team_member?.full_name, "Ana")
  assert.deepEqual(addSent([msg("1", 1)], withAuthor, new Set()).map((m) => m.id), ["1", "n1"])
})

test("addArrived: a row takes the place of one bubble only", () => {
  // Two photos sent in a row, both answered before realtime brought either.
  const thread = [msg("1", 1), photo("temp-1", 10), photo("temp-2", 12)]
  const one = addArrived(thread, photo("r1", 10))
  assert.deepEqual(one.map((m) => m.id), ["1", "temp-2", "r1"])
  const both = addArrived(one, photo("r2", 12))
  assert.deepEqual(both.map((m) => m.id), ["1", "r1", "r2"])
  assert.deepEqual(addArrived(both, photo("r2", 12)).map((m) => m.id), ["1", "r1", "r2"], "a repeat is not doubled")
})

test("mergeConversations: a conversation realtime moved during the read keeps its newer message", () => {
  const prev = [conv("a", 50, 2), conv("b", 20)]
  const fresh = [conv("b", 20), conv("a", 10, 1)] // read before a's new message
  const merged = mergeConversations(prev, fresh, new Set(["a"]), null)
  assert.deepEqual(merged.map((c) => c.contact.id), ["a", "b"], "moved back to the top")
  assert.equal(merged[0].lastInteraction.occurred_at, at(50))
  assert.equal(merged[0].unreadCount, 2)
})

test("mergeConversations: two messages of the same second: the one realtime brought last stays", () => {
  // WhatsApp stamps whole seconds. The read saw the first of two photos.
  const first = { ...conv("a", 40, 1), lastInteraction: msg("p1", 40, { contact_id: "a" }) }
  const second = { ...conv("a", 40, 2), lastInteraction: msg("p2", 40, { contact_id: "a" }) }
  const merged = mergeConversations([second], [first], new Set(["a"]), null)
  assert.equal(merged[0].lastInteraction.id, "p2")
  assert.equal(merged[0].unreadCount, 2)
  // The same message on both sides: the server's row.
  const same = mergeConversations([second], [{ ...second, unreadCount: 0 }], new Set(["a"]), null)
  assert.equal(same[0].unreadCount, 0)
})

test("mergeConversations: otherwise the server's view wins", () => {
  // b's newer message on screen did not arrive during this read: the server
  // knows better (read elsewhere, or merged away).
  const prev = [conv("b", 50, 3), conv("a", 10)]
  const fresh = [conv("a", 10), conv("b", 5, 0)]
  const merged = mergeConversations(prev, fresh, new Set(), null)
  assert.deepEqual(merged.map((c) => [c.contact.id, c.unreadCount]), [["a", 0], ["b", 0]])

  // A contact merged away is gone even if realtime touched it.
  const gone = mergeConversations([conv("x", 60), conv("a", 10)], [conv("a", 10)], new Set(["x"]), null)
  assert.deepEqual(gone.map((c) => c.contact.id), ["a"])
})

test("mergeConversations: the conversation open on screen stays read", () => {
  const merged = mergeConversations([conv("a", 50, 0)], [conv("a", 10, 4)], new Set(["a"]), "a")
  assert.equal(merged[0].unreadCount, 0)
  const plain = mergeConversations([], [conv("a", 10, 4), conv("b", 5, 1)], new Set(), "a")
  assert.deepEqual(plain.map((c) => c.unreadCount), [0, 1])
})

test("mergeConversations: the server's order stands for everything else", () => {
  const fresh = [conv("a", 30), conv("b", 30), conv("c", 10)]
  assert.deepEqual(
    mergeConversations([], fresh, new Set(), null).map((c) => c.contact.id),
    ["a", "b", "c"]
  )
})
