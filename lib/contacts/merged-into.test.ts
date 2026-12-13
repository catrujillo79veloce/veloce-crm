// ---------------------------------------------------------------------------
// Tests for following a merged-away contact to the one that kept its history.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { mergedInto } from "@/lib/contacts/merged-into"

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
