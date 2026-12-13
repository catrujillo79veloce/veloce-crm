// ---------------------------------------------------------------------------
// The WhatsApp key cases exist twice: in TypeScript (whatsapp-key-cases.ts,
// what whatsappKey() is tested against) and in the SQL test of
// crm_whatsapp_key (supabase/tests/contact_dedup.sql). This test fails when
// the two tables drift apart, so both twins keep being checked against the
// same cases.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"

import { WHATSAPP_KEY_CASES } from "@/lib/contacts/whatsapp-key-cases"

const SQL_TEST = path.join(__dirname, "..", "..", "supabase", "tests", "contact_dedup.sql")

/** One SQL literal: 'text' ('' is a quote) or null. */
function readLiteral(src: string, at: number): { value: string | null; end: number } {
  if (src.startsWith("null", at)) return { value: null, end: at + 4 }
  if (src[at] !== "'") throw new Error(`expected a literal at ${at}: ${src.slice(at, at + 20)}`)
  let value = ""
  let i = at + 1
  for (;;) {
    if (i >= src.length) throw new Error("unterminated literal")
    if (src[i] === "'") {
      if (src[i + 1] === "'") {
        value += "'"
        i += 2
        continue
      }
      return { value, end: i + 1 }
    }
    value += src[i]
    i += 1
  }
}

/** The (input, expected) rows between the whatsapp-key-cases markers. */
function sqlCases(sql: string): Array<[string | null, string | null]> {
  const start = sql.indexOf("-- whatsapp-key-cases:start")
  const end = sql.indexOf("-- whatsapp-key-cases:end")
  assert.ok(start >= 0 && end > start, "markers not found in contact_dedup.sql")
  const rows: Array<[string | null, string | null]> = []
  for (const raw of sql.slice(start, end).split("\n").slice(1)) {
    const line = raw.trim()
    if (line === "") continue
    assert.ok(line.startsWith("("), `not a case row: ${line}`)
    const first = readLiteral(line, 1)
    assert.equal(line.slice(first.end, first.end + 2), ", ", `bad row: ${line}`)
    const second = readLiteral(line, first.end + 2)
    assert.match(line.slice(second.end), /^\),?$/, `bad row end: ${line}`)
    rows.push([first.value, second.value])
  }
  return rows
}

test("the SQL test checks crm_whatsapp_key against exactly these cases", () => {
  const sql = readFileSync(SQL_TEST, "utf8")
  assert.deepEqual(sqlCases(sql), WHATSAPP_KEY_CASES.map(([input, key]) => [input, key]))
  // The SQL block also counts the rows it ran.
  assert.match(sql, new RegExp(`v_n = ${WHATSAPP_KEY_CASES.length}\\b`))
})

test("the cases are unique and cover every rule", () => {
  const inputs = WHATSAPP_KEY_CASES.map(([input]) => input)
  assert.equal(new Set(inputs).size, inputs.length, "repeated input")
  const keys = WHATSAPP_KEY_CASES.map(([, key]) => key)
  assert.ok(keys.includes(null), "a case without a key")
  assert.ok(keys.some((k) => k?.startsWith("57")), "a Colombian mobile")
  assert.ok(keys.some((k) => k !== null && /^[0-9]{16,}$/.test(k)), "a user id with 16+ digits")
  assert.ok(keys.some((k) => k !== null && /[A-Za-z]/.test(k)), "a user id kept as is")
})
