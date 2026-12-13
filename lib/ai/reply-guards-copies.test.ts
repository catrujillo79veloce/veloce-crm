// ---------------------------------------------------------------------------
// Tests for the bot's last look when one customer is saved as two contacts.
//
// A new customer sends "hola" and, a couple of seconds later, "info de la
// bici". Both webhooks run at once, neither finds the contact, and each
// creates one. Each run then writes a reply: the customer must get only one,
// the one for the newer message (whose history has both).
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { customerCopies, replyStillWanted, shouldAIReplyToAll } from "@/lib/ai/reply-guards"
import { pauseAIForContact } from "@/lib/ai/should-reply"
import type { createAdminClient } from "@/lib/supabase/admin"
import {
  CONTACT,
  CUSTOMER_MESSAGE_ID,
  PHONE,
  contact,
  customerMessage,
  world,
} from "@/lib/test-support/whatsapp-world"

const COPY = "contact-new-copy"
const SECOND_MESSAGE_ID = "wamid.customer-2"
const phone = `+${PHONE}`

/** Two copies, the customer's first message on one and the next on the other. */
function savedTwice(secondsBetween: number) {
  return world({
    contacts: [contact(), contact({ id: COPY })],
    interactions: [
      customerMessage(0),
      { ...customerMessage(secondsBetween, SECOND_MESSAGE_ID), contact_id: COPY },
    ],
  })
}

/** Both runs' last look, as process-inbound calls it. */
async function bothRuns(db: ReturnType<typeof world>) {
  const first = await replyStillWanted(db.client, CONTACT, "whatsapp_message", CUSTOMER_MESSAGE_ID, {
    phone,
  })
  const second = await replyStillWanted(db.client, COPY, "whatsapp_message", SECOND_MESSAGE_ID, {
    phone,
  })
  return { first, second }
}

test("saved twice, two messages 1–4 s apart: only the newer one is answered", async () => {
  for (const seconds of [1, 2, 4]) {
    const { first, second } = await bothRuns(savedTwice(seconds))
    assert.deepEqual(first, { ok: false, reason: "newer_message" }, `${seconds} s`)
    assert.deepEqual(second, { ok: true }, `${seconds} s`)
  }
})

test("saved twice, both messages in the same second: exactly one is answered", async () => {
  const { first, second } = await bothRuns(savedTwice(0))
  assert.equal([first.ok, second.ok].filter(Boolean).length, 1)
})

test("the copies are found however the phone was stored", async () => {
  const db = world({
    contacts: [contact(), contact({ id: COPY, whatsapp_phone: PHONE })],
  })
  assert.deepEqual(await customerCopies(db.client, CONTACT, phone), [CONTACT, COPY])
  assert.deepEqual(await customerCopies(db.client, CONTACT, null), [CONTACT])
})

test("bot switched off by hand on one copy: no reply on the other one", async () => {
  const db = savedTwice(2)
  await pauseAIForContact(db.client, CONTACT, { manual: true })

  const copies = await customerCopies(db.client, COPY, phone)
  assert.deepEqual(await shouldAIReplyToAll(db.client, copies), {
    ok: false,
    reason: "contact_takeover",
  })
  const { second } = await bothRuns(db)
  assert.deepEqual(second, { ok: false, reason: "contact_takeover" })
})

test("if the copies cannot be looked up, the contact itself still decides", async () => {
  const db = savedTwice(2)
  const failure = { data: null, error: { message: "connection reset" } }
  const broken: unknown = new Proxy(
    {},
    {
      get: (_t, prop) =>
        prop === "then"
          ? (resolve: (v: typeof failure) => unknown) => resolve(failure)
          : () => broken,
    }
  )
  const client = {
    from: (table: string) => (table === "crm_contacts" ? broken : db.from(table)),
  } as unknown as ReturnType<typeof createAdminClient>

  assert.deepEqual(await customerCopies(client, COPY, phone), [COPY])
})
