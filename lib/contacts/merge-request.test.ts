// ---------------------------------------------------------------------------
// Tests for the merge API's request handling: what it sends to
// crm_merge_contacts and what it answers.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { mergeContactsRequest } from "@/lib/contacts/merge-request"
import { FakeSupabase } from "@/lib/test-support/fake-supabase"
import { stubClient, type RpcAnswer } from "@/lib/test-support/client-stubs"

const KEEPER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const DUPLICATE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

function db(answer: RpcAnswer) {
  return stubClient(new FakeSupabase(), { rpc: { crm_merge_contacts: () => answer } })
}

test("calls crm_merge_contacts with the keeper, the duplicate and the dialog as reason", async () => {
  const { client, rpcCalls } = db({
    data: {
      keeper_id: KEEPER,
      removed_id: DUPLICATE,
      moved_counts: { crm_interactions: 3 },
      dropped_counts: {},
    },
    error: null,
  })
  const answer = await mergeContactsRequest(client, KEEPER, DUPLICATE)
  assert.deepEqual(rpcCalls, [
    {
      fn: "crm_merge_contacts",
      args: { p_keeper: KEEPER, p_duplicate: DUPLICATE, p_reason: "dialog" },
    },
  ])
  assert.deepEqual(answer, {
    status: 200,
    body: {
      success: true,
      keeper_id: KEEPER,
      removed_id: DUPLICATE,
      moved_counts: { crm_interactions: 3 },
      dropped_counts: {},
    },
  })
})

test("a contact merged into itself is refused before the database, whatever the case", async () => {
  for (const duplicate of [KEEPER, KEEPER.toUpperCase(), ` ${KEEPER} `]) {
    const { client, rpcCalls } = db({ data: null, error: null })
    const answer = await mergeContactsRequest(client, KEEPER, duplicate)
    assert.equal(answer.status, 400, duplicate)
    assert.equal(answer.body.error, "No puedes fusionar un contacto consigo mismo")
    assert.equal(rpcCalls.length, 0)
  }
})

test("a request without a duplicate is a 400", async () => {
  for (const duplicate of [undefined, "", 42, null]) {
    const { client, rpcCalls } = db({ data: null, error: null })
    assert.equal((await mergeContactsRequest(client, KEEPER, duplicate)).status, 400)
    assert.equal(rpcCalls.length, 0)
  }
})

test("database errors come back in Spanish with their status", async () => {
  const cases: [RpcAnswer["error"], number][] = [
    [{ code: "22023", message: "no se puede fusionar un contacto consigo mismo" }, 400],
    [{ code: "P0002", message: `contacto no encontrado: ${DUPLICATE}` }, 404],
    [{ code: "42501", message: "permiso denegado" }, 403],
    [{ code: "55P03", message: "canceling statement due to lock timeout" }, 409],
  ]
  for (const [error, status] of cases) {
    const { client } = db({ data: null, error })
    const answer = await mergeContactsRequest(client, KEEPER, DUPLICATE)
    assert.equal(answer.status, status, error?.code)
    assert.equal(answer.body.success, false)
    assert.ok(!answer.body.error?.includes(error!.message), error?.code)
  }
})

test("an empty answer still reports who was kept and who removed", async () => {
  const { client } = db({ data: null, error: null })
  const answer = await mergeContactsRequest(client, KEEPER, DUPLICATE)
  assert.equal(answer.status, 200)
  assert.equal(answer.body.keeper_id, KEEPER)
  assert.equal(answer.body.removed_id, DUPLICATE)
})
