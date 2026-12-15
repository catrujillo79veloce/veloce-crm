// Tests for server-read.ts.
//
//   npm test

import { test } from "node:test"
import assert from "node:assert/strict"

import { isNumber, serverRead } from "@/lib/realtime/server-read"

test("a good answer passes through", async () => {
  assert.deepEqual(await serverRead(async () => [1, 2], Array.isArray, "list"), [1, 2])
  assert.equal(await serverRead(async () => 3, isNumber, "count"), 3)
})

test("an undefined answer (a 504, or the redirect to /login) rejects instead of reaching the screen", async () => {
  await assert.rejects(
    serverRead(async () => undefined as unknown as number[], Array.isArray, "refreshConversations"),
    /refreshConversations: the answer was not what was asked for/
  )
  await assert.rejects(serverRead(async () => undefined as unknown as number, isNumber, "count"))
  await assert.rejects(serverRead(async () => NaN, isNumber, "count"))
})

test("a failed action still rejects with its own error", async () => {
  await assert.rejects(
    serverRead(() => Promise.reject(new Error("boom")), Array.isArray, "list"),
    /boom/
  )
})

test("an action that never settles rejects at the deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pending = serverRead(() => new Promise<number[]>(() => {}), Array.isArray, "list", 20_000)
  let settled = false
  pending.catch(() => {}).finally(() => (settled = true))
  t.mock.timers.tick(19_999)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(settled, false)
  t.mock.timers.tick(1)
  await assert.rejects(pending, /list: no answer in 20 s/)
})

test("an answer in time clears the deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  assert.equal(await serverRead(async () => 1, isNumber, "count", 20_000), 1)
  // Nothing left behind to fire later.
  t.mock.timers.tick(60_000)
})
