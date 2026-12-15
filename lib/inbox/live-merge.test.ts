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
  rowsForBubbles,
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

// Photos sent without text: same direction, same empty body. `file` is the
// link the send routes store as it was sent.
const photo = (id: string, s: number, file: string) =>
  msg(id, s, { direction: "outbound", body: "", media_type: "image", media_url: file })
// A text the operator sent: "ok" twice is the hard case.
const sentText = (id: string, s: number, body = "ok") =>
  msg(id, s, { direction: "outbound", body, media_type: null, media_url: null })

test("sameMessage: each part must match", () => {
  assert.equal(sameMessage(sentText("a", 10), sentText("b", 12)), true)
  assert.equal(sameMessage(sentText("a", 10), { ...sentText("b", 12), direction: "inbound" }), false, "direction")
  assert.equal(sameMessage(sentText("a", 10), sentText("b", 12, "ok!")), false, "text")
  assert.equal(sameMessage(sentText("a", 10), sentText("b", 39)), true, "29 s apart")
  assert.equal(sameMessage(sentText("a", 10), sentText("b", 41)), false, "31 s apart")
  assert.equal(
    sameMessage(sentText("a", 10), msg("b", 10, { direction: "outbound", body: "ok", media_type: undefined, media_url: undefined })),
    true,
    "a text bubble (null) and its row without the fields"
  )
})

test("sameMessage: two photos, or a photo and a voice note, without text are not the same", () => {
  const voice = msg("v", 10, { direction: "outbound", body: "", media_type: "audio", media_url: "f1" })
  assert.equal(sameMessage(photo("p", 10, "f1"), voice), false, "same link, another kind")
  assert.equal(sameMessage(photo("p", 10, "f1"), photo("q", 12, "f2")), false, "another file")
  assert.equal(sameMessage(photo("temp-1", 10, "f1"), photo("r1", 11, "f1")), true, "the bubble and its row")
})

test("addSent: the bubble is left out when its own row came on screen during the send", () => {
  const thread = addSent([msg("1", 1), sentText("r1", 11)], sentText("temp-1", 12), new Set(["r1"]))
  assert.deepEqual(thread.map((m) => m.id), ["1", "r1"])
})

test("addSent: an equal message sent earlier does not hide the second one's bubble", () => {
  // r1 (the first "ok") came on screen before the second send started.
  const thread = addSent([sentText("r1", 1)], sentText("temp-2", 10), new Set())
  assert.deepEqual(thread.map((m) => m.id), ["r1", "temp-2"])
  // Its row arrives: it takes the bubble's place.
  assert.deepEqual(addArrived(thread, sentText("r2", 11)).map((m) => m.id), ["r1", "r2"])
})

test("addSent: something else arriving during the send (the customer's reply) does not hide the bubble", () => {
  const reply = msg("c1", 11, { body: "gracias" })
  const thread = addSent([sentText("r0", 1), reply], sentText("temp-1", 12), new Set(["c1"]))
  assert.deepEqual(thread.map((m) => m.id), ["r0", "c1", "temp-1"])
})

test("addSent: a stored row (a note) replaces the copy realtime brought without the author", () => {
  const live = msg("n1", 5, { type: "note", body: "nota" })
  const withAuthor = { ...live, team_member: { full_name: "Ana" } } as Interaction
  const thread = addSent([msg("1", 1), live], withAuthor, new Set(["n1"]))
  assert.equal(thread.length, 2)
  assert.equal((thread[1] as Interaction & { team_member?: { full_name: string } }).team_member?.full_name, "Ana")
  assert.deepEqual(addSent([msg("1", 1)], withAuthor, new Set()).map((m) => m.id), ["1", "n1"])
  // A second note with the same text is its own row: it is added, never
  // taken for the first one.
  const second = msg("n2", 6, { type: "note", body: "nota" })
  assert.deepEqual(addSent(thread, second, new Set(["n1", "n2"])).map((m) => m.id), ["1", "n1", "n2"])
})

test("addArrived: a row takes the place of one bubble only", () => {
  // "ok" twice, both answered before realtime brought either.
  const thread = [msg("1", 1), sentText("temp-1", 10), sentText("temp-2", 12)]
  const one = addArrived(thread, sentText("r1", 10))
  assert.deepEqual(one.map((m) => m.id), ["1", "temp-2", "r1"])
  const both = addArrived(one, sentText("r2", 12))
  assert.deepEqual(both.map((m) => m.id), ["1", "r1", "r2"])
  assert.deepEqual(addArrived(both, sentText("r2", 12)).map((m) => m.id), ["1", "r1", "r2"], "a repeat is not doubled")
})

test("addArrived: a late event for a row a reload already showed leaves the other bubbles alone", () => {
  // A reload put r1 on screen (and took temp-1's place); the second "ok" is
  // still waiting for its row when r1's realtime event finally comes.
  const thread = [sentText("r1", 10), sentText("temp-2", 12)]
  assert.deepEqual(addArrived(thread, sentText("r1", 10)).map((m) => m.id), ["r1", "temp-2"])
})

test("rowsForBubbles: a row stands for one bubble on screen, oldest first", () => {
  const onScreen = [msg("1", 1), sentText("temp-1", 10), sentText("temp-2", 12)]
  assert.deepEqual(Array.from(rowsForBubbles(onScreen, [sentText("r1", 10)])), ["r1"])
  assert.deepEqual(
    Array.from(rowsForBubbles(onScreen, [sentText("r1", 10), sentText("r2", 12), sentText("r3", 13)])).sort(),
    ["r1", "r2"],
    "two bubbles, two rows: the third row is not one of them"
  )
  assert.deepEqual(Array.from(rowsForBubbles([msg("1", 1), sentText("r0", 5)], [sentText("r1", 10)])), [], "a stored row is not a bubble")
  assert.deepEqual(Array.from(rowsForBubbles(onScreen, [msg("c", 11, { body: "gracias" })])), [], "nothing equal")
})

test("the second 'ok': a reload that brings the first one's row mid-send does not hide it", () => {
  // The first "ok" is still a bubble when the second send starts; a reload
  // during that send brings r1 (the first one's row). r1 stood for the
  // first bubble: it must not count as the second one's row.
  const onScreen = [msg("1", 1), sentText("temp-1", 10)]
  const answered = rowsForBubbles(onScreen, [sentText("r1", 10)])
  const arrivedSinceSend = new Set(["r1"].filter((id) => !answered.has(id)))
  const afterReload = mergeThread(onScreen, [msg("1", 1), sentText("r1", 10)], new Set())
  assert.deepEqual(afterReload.map((m) => m.id), ["1", "r1"])
  assert.deepEqual(
    addSent(afterReload, sentText("temp-2", 15), arrivedSinceSend).map((m) => m.id),
    ["1", "r1", "temp-2"]
  )
})

test("ArrivalLog.noteAll: several keys at once, at the same time", () => {
  const log = new ArrivalLog()
  log.note("old", 1_000)
  log.noteAll(["a", "b"], 5_000)
  assert.deepEqual(Array.from(log.since(5_000)).sort(), ["a", "b"])
  log.noteAll([], 200_000)
  assert.deepEqual(Array.from(log.since(0)), [], "an empty call still forgets the old ones")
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
