import { test } from "node:test"
import assert from "node:assert/strict"
import {
  cleanProfileName,
  hasPlaceholderName,
  parseProfileName,
  saveProfileName,
} from "./profile-name"

/* eslint-disable @typescript-eslint/no-explicit-any */

const event = (payload: any, event_type = "whatsapp.messages") => ({
  data: { event_type, payload },
})

test("reads the name and every address from the account-level copy", () => {
  assert.deepEqual(
    parseProfileName(
      event({
        contacts: [{ profile: { name: " Ana  Pérez " }, wa_id: "573000000101" }],
        messages: [{ from: "+573000000101", from_user_id: "CO.2433000000000001" }],
      })
    ),
    {
      name: "Ana Pérez",
      addresses: ["+573000000101", "573000000101", "CO.2433000000000001"],
    }
  )
})

test("a customer who hides the number is known by the user id", () => {
  const p = parseProfileName(
    event({
      contacts: [{ profile: { name: "Luis" }, user_id: "CO.2433000000000001" }],
      messages: [{ from: "", from_user_id: "CO.2433000000000001" }],
    })
  )
  assert.deepEqual(p?.addresses, ["CO.2433000000000001"])
})

test("delivery statuses, other events and empty names give nothing", () => {
  const contacts = [{ profile: { name: "Ana" }, wa_id: "573000000101" }]
  assert.equal(parseProfileName(event({ contacts, statuses: [{}] })), null)
  assert.equal(
    parseProfileName(event({ contacts, messages: [{ from: "573000000101" }] }, "message.received")),
    null
  )
  assert.equal(
    parseProfileName(
      event({ contacts: [{ profile: { name: "" }, wa_id: "573000000101" }], messages: [{}] })
    ),
    null
  )
  assert.equal(parseProfileName({}), null)
})

test("a name needs at least one letter and has a limit", () => {
  assert.equal(cleanProfileName("."), null)
  assert.equal(cleanProfileName("🚴🏽‍♂️"), null)
  assert.equal(cleanProfileName(undefined), null)
  assert.equal(cleanProfileName("a".repeat(200))?.length, 60)
})

test("only numbers and 'Cliente oculto' count as missing names", () => {
  assert.ok(hasPlaceholderName({ first_name: "+573000000101", last_name: "" }))
  assert.ok(hasPlaceholderName({ first_name: "Cliente", last_name: "oculto …1234" }))
  assert.ok(!hasPlaceholderName({ first_name: "Ana", last_name: "" }))
  assert.ok(!hasPlaceholderName({ first_name: "Cliente", last_name: "Taller" }))
  assert.ok(!hasPlaceholderName({ first_name: "3000000101", last_name: "Bici roja" }))
})

function fakeDb(tables: Record<string, any[]>) {
  const from = (table: string) => {
    const filters: [string, unknown][] = []
    let changes: any = null
    const run = () => {
      const rows = tables[table].filter((r) => filters.every(([k, v]) => r[k] === v))
      if (changes) rows.forEach((r) => Object.assign(r, changes))
      return rows
    }
    const q: any = {
      select: () => q,
      update: (c: any) => ((changes = c), q),
      eq: (k: string, v: unknown) => (filters.push([k, v]), q),
      maybeSingle: async () => ({ data: run()[0] ? { ...run()[0] } : null }),
      then: (ok: any) => ok({ data: run().map((r) => ({ ...r })), error: null }),
    }
    return q
  }
  return { from } as any
}

const profile = { name: "Ana Pérez Gil", addresses: ["573000000101"] }

test("fills the name in, and in the titles that carried the number", async () => {
  const db = {
    crm_contacts: [{ id: "c", first_name: "+573000000101", last_name: "" }],
    crm_leads: [
      { id: "l", contact_id: "c", title: "Interés de compra — +573000000101" },
      { id: "m", contact_id: "c", title: "Bici de ruta" },
    ],
    crm_tasks: [
      { id: "t", contact_id: "c", title: "Seguir cliente interesado: +573000000101" },
    ],
  }
  const out = await saveProfileName(fakeDb(db), profile, { find: async () => "c" })
  assert.equal(out, "saved")
  assert.equal(db.crm_contacts[0].first_name, "Ana")
  assert.equal(db.crm_contacts[0].last_name, "Pérez Gil")
  assert.equal(db.crm_leads[0].title, "Interés de compra — Ana Pérez Gil")
  assert.equal(db.crm_leads[1].title, "Bici de ruta")
  assert.equal(db.crm_tasks[0].title, "Seguir cliente interesado: Ana Pérez Gil")
})

test("never replaces a name the contact already has", async () => {
  const db = {
    crm_contacts: [{ id: "c", first_name: "Anita", last_name: "la del taller" }],
    crm_leads: [],
    crm_tasks: [],
  }
  const out = await saveProfileName(fakeDb(db), profile, { find: async () => "c" })
  assert.equal(out, "has_name")
  assert.equal(db.crm_contacts[0].first_name, "Anita")
})

test("waits for the contact the other webhook is creating, then gives up", async () => {
  const db = {
    crm_contacts: [{ id: "c", first_name: "+573000000101", last_name: "" }],
    crm_leads: [],
    crm_tasks: [],
  }
  let calls = 0
  const waits: number[] = []
  const sleep = async (ms: number) => void waits.push(ms)
  const late = async () => (++calls >= 2 ? "c" : null)
  assert.equal(await saveProfileName(fakeDb(db), profile, { find: late, sleep }), "saved")
  assert.deepEqual(waits, [3000])
  assert.equal(
    await saveProfileName(fakeDb(db), profile, { find: async () => null, sleep }),
    "no_contact"
  )
})
