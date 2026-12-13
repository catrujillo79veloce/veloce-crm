// ---------------------------------------------------------------------------
// Tests for the public web form (/api/lead-form/submit): the person is only
// thanked when their lead was saved. The route runs whole, against a
// stand-in for the database's REST API (fetch). Names, numbers and addresses
// are made up.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"
import { NextRequest } from "next/server"

import { POST } from "@/app/api/lead-form/submit/route"

type DbError = { code: string; message: string }
type Call = { table: string; method: string; body: unknown }

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

/**
 * The REST API of a database where nobody is known yet (every lookup comes
 * back empty) and every write succeeds, except on the table `refuse` names.
 */
function restApi(refuse?: { table: string; error: DbError }) {
  const calls: Call[] = []
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const table = url.pathname.replace(/^\/rest\/v1\//, "")
    const method = init.method ?? "GET"
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined
    calls.push({ table, method, body })
    if (method === "GET") return json([])
    if (refuse?.table === table) return json(refuse.error, 409)
    // The new contact, asked back as one object (.select("id").single()).
    if (table === "crm_contacts") return json({ id: "contact-web-1" }, 201)
    return new Response(null, { status: 201 })
  }
  return { fetch, calls }
}

/** POSTs the form from `ip` with `fetch` standing in for the database. */
async function submit(fetch: typeof globalThis.fetch, ip: string) {
  const saved = {
    fetch: globalThis.fetch,
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    key: process.env.SUPABASE_SERVICE_ROLE_KEY,
    log: console.log,
    error: console.error,
  }
  const errors: string[] = []
  globalThis.fetch = fetch
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://db.test"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key"
  console.log = () => {}
  console.error = (...a: unknown[]) => errors.push(a.map(String).join(" "))
  try {
    const response = await POST(
      new NextRequest("http://localhost/api/lead-form/submit", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({
          first_name: "Luis",
          last_name: "Gómez",
          phone: "300 000 0303",
          email: "luis@example.com",
          message: "Quiero info de la bici de ruta",
        }),
      })
    )
    return { status: response.status, body: await response.json(), errors }
  } finally {
    globalThis.fetch = saved.fetch
    process.env.NEXT_PUBLIC_SUPABASE_URL = saved.url
    process.env.SUPABASE_SERVICE_ROLE_KEY = saved.key
    console.log = saved.log
    console.error = saved.error
  }
}

const writes = (calls: Call[], table: string) =>
  calls.filter((c) => c.table === table && c.method === "POST")

test("a lead the database refuses: a 500 in Spanish, no thanks, and the error logged", async () => {
  const refused = {
    code: "23503",
    message: 'insert or update on table "crm_leads" violates foreign key constraint "crm_leads_contact_id_fkey"',
  }
  const db = restApi({ table: "crm_leads", error: refused })
  const { status, body, errors } = await submit(db.fetch as typeof fetch, "203.0.113.10")

  assert.equal(status, 500)
  assert.equal(body.success, false)
  assert.match(body.error, /No pudimos guardar tu solicitud/)
  assert.doesNotMatch(JSON.stringify(body), /Gracias/)
  assert.ok(
    errors.some((e) => e.includes("Lead creation failed") && e.includes("23503")),
    "the refusal is in the logs"
  )
  // Nothing is added on top of the lead that was not saved.
  assert.equal(writes(db.calls, "crm_interactions").length, 0)
})

test("a lead saved: the person is thanked, and lead and interaction are written", async () => {
  const db = restApi()
  const { status, body } = await submit(db.fetch as typeof fetch, "203.0.113.11")

  assert.equal(status, 200)
  assert.equal(body.success, true)
  assert.match(body.message, /Gracias/)
  assert.equal(writes(db.calls, "crm_leads").length, 1)
  assert.equal((writes(db.calls, "crm_leads")[0].body as { contact_id: string }).contact_id, "contact-web-1")
  assert.equal(writes(db.calls, "crm_interactions").length, 1)
})
