// ---------------------------------------------------------------------------
// Tests for the [ASESOR: ...] hand-off marker and the campaigns block.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import { extractAdvisorRequest, isAdminPhone } from "@/lib/ai/escalation"
import { formatCampaignsBlock, normalizeCampaigns } from "@/lib/ai/campaigns"

test("the marker is removed and its reason returned", () => {
  const out = extractAdvisorRequest(
    "Un asesor te confirma la talla enseguida 🙌\n[ASESOR: pregunta si hay F7 talla 53 en rojo]"
  )
  assert.equal(out.text, "Un asesor te confirma la talla enseguida 🙌")
  assert.equal(out.reason, "pregunta si hay F7 talla 53 en rojo")
})

test("a reply without marker is untouched", () => {
  const out = extractAdvisorRequest("El Bike Fit dura 1h15. Te agendo?")
  assert.equal(out.text, "El Bike Fit dura 1h15. Te agendo?")
  assert.equal(out.reason, null)
})

test("a bare marker still asks for a human; the photo marker survives", () => {
  const out = extractAdvisorRequest("Claro!\n[FOTO: Kask Protone Icon]\n[ASESOR]")
  assert.equal(out.text, "Claro!\n[FOTO: Kask Protone Icon]")
  assert.equal(out.reason, "El cliente necesita un asesor")
})

test("operator phone matches with or without +", async () => {
  assert.equal(await isAdminPhone("+573176354893"), true)
  assert.equal(await isAdminPhone("573176354893"), true)
  assert.equal(await isAdminPhone("573001112233"), false)
})

test("campaign settings are validated before reaching the prompt", () => {
  const campaigns = normalizeCampaigns([
    { nombre: " Orbea Oiz H30 ", detalle: "Reel de MTB" },
    { nombre: "" },
    "basura",
    { nombre: "Colnago V3" },
  ])
  assert.deepEqual(campaigns, [
    { nombre: "Orbea Oiz H30", detalle: "Reel de MTB" },
    { nombre: "Colnago V3" },
  ])
  assert.equal(normalizeCampaigns("x").length, 0)
  assert.equal(formatCampaignsBlock([]), "")
  assert.ok(formatCampaignsBlock(campaigns).includes("- Orbea Oiz H30: Reel de MTB"))
})

test("payment lines are validated and the block carries the safety rules", async () => {
  const { formatPaymentBlock, normalizePaymentLines } = await import(
    "@/lib/ai/payments"
  )
  const lines = normalizePaymentLines(["  Cuenta  de ahorros X 123 ", "", 7, "Llave @abc"])
  assert.deepEqual(lines, ["Cuenta de ahorros X 123", "Llave @abc"])
  assert.equal(normalizePaymentLines("x").length, 0)
  assert.equal(formatPaymentBlock([]), "")
  const block = formatPaymentBlock(lines)
  assert.ok(block.includes("- Cuenta de ahorros X 123"))
  assert.ok(block.includes("NUNCA des otra cuenta"))
  assert.ok(block.includes("nunca digas que el pago fue recibido"))
})

test("customerContactLines gives number and wa.me link only for real phones", async () => {
  const { customerContactLines } = await import("./escalation")
  assert.equal(customerContactLines(null), "")
  assert.equal(customerContactLines("123"), "")
  const lines = customerContactLines("+57 300 123 4567")
  assert.match(lines, /\+573001234567/)
  assert.match(lines, /https:\/\/wa\.me\/573001234567/)
})
