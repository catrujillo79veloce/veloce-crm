// ---------------------------------------------------------------------------
// Tests for following a merged-away contact to the one that kept its history.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  CONTACT_GONE_MESSAGE,
  MERGED_AWAY_MESSAGE,
  goneContactMessage,
  mergedInto,
} from "@/lib/contacts/merged-into"
import { FakeSupabase } from "@/lib/test-support/fake-supabase"
import { mergeLog, stubClient } from "@/lib/test-support/client-stubs"

const REMOVED = "11111111-1111-4111-8111-111111111111"
const KEEPER = "22222222-2222-4222-8222-222222222222"

type RpcAnswer = { data: unknown; error: { code?: string; message: string } | null }

/** A client whose rpc answers once, and remembers how it was called. */
function client(answer: RpcAnswer) {
  const calls: { fn: string; args: unknown }[] = []
  return {
    calls,
    rpc(fn: string, args: unknown) {
      calls.push({ fn, args })
      return Promise.resolve(answer)
    },
  }
}

// The stub has only what mergedInto uses.
type Client = Parameters<typeof mergedInto>[0]

test("a merged contact leads to its keeper", async () => {
  const stub = client({ data: KEEPER, error: null })
  assert.equal(await mergedInto(stub as unknown as Client, REMOVED), KEEPER)
  assert.deepEqual(stub.calls, [{ fn: "crm_contact_merged_into", args: { p_id: REMOVED } }])
})

test("a contact never merged leads nowhere", async () => {
  const stub = client({ data: null, error: null })
  assert.equal(await mergedInto(stub as unknown as Client, REMOVED), null)
})

test("a failed lookup (function not installed yet) leads nowhere", async () => {
  const stub = client({
    data: null,
    error: { code: "PGRST202", message: "Could not find the function" },
  })
  assert.equal(await mergedInto(stub as unknown as Client, REMOVED), null)
})

test("never redirects a contact to itself", async () => {
  const stub = client({ data: REMOVED, error: null })
  assert.equal(await mergedInto(stub as unknown as Client, REMOVED), null)
})

test("a malformed id is not even looked up", async () => {
  const stub = client({ data: KEEPER, error: null })
  assert.equal(await mergedInto(stub as unknown as Client, "not-a-uuid"), null)
  assert.equal(stub.calls.length, 0)
})

test("an answer that is not an id is ignored", async () => {
  const stub = client({ data: { keeper: KEEPER }, error: null })
  assert.equal(await mergedInto(stub as unknown as Client, REMOVED), null)
})

test("a text answer that is not a uuid is ignored too (it would build a bad link)", async () => {
  for (const data of ["not-a-uuid", "", `${KEEPER}x`]) {
    const stub = client({ data, error: null })
    assert.equal(await mergedInto(stub as unknown as Client, REMOVED), null, data)
  }
})

// --- goneContactMessage ------------------------------------------------------

function contacts(...ids: string[]) {
  return new FakeSupabase({ crm_contacts: ids.map((id) => ({ id })) })
}

test("a contact that still exists is not gone: the refusal was about something else", async () => {
  const { client: db } = stubClient(contacts(REMOVED), { rpc: mergeLog({ [REMOVED]: KEEPER }) })
  assert.equal(await goneContactMessage(db, REMOVED), null)
})

test("a contact merged away is explained as merged", async () => {
  const { client: db } = stubClient(contacts(KEEPER), { rpc: mergeLog({ [REMOVED]: KEEPER }) })
  assert.equal(await goneContactMessage(db, REMOVED), MERGED_AWAY_MESSAGE)
})

test("a contact deleted and never merged is explained as gone", async () => {
  const { client: db } = stubClient(contacts(KEEPER), { rpc: mergeLog({}) })
  assert.equal(await goneContactMessage(db, REMOVED), CONTACT_GONE_MESSAGE)
})
