// ---------------------------------------------------------------------------
// Tests for the website catalog reader.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  formatWebCatalogLines,
  formatWebCatalogParts,
  formatWebProductDetail,
  formatWebProductLine,
  parseProductsFromHtml,
  pickRelevantProducts,
  webProductUrl,
} from "@/lib/ai/web-catalog"

// Same shape as the literal embedded in bicicletasveloce.com's home page:
// unquoted keys, nested arrays/objects, brackets inside strings.
const PAGE = `<html><script>
  const productos = [
    { cat:"Ruta", marca:"Pinarello", nombre:"F7 Ultegra Di2", fit:true, precio:"$24.900.000", antes:"$34.900.000",
      foto:"img/productos/pinarello-f7-roja-1.jpg",
      variantes:[{color:"Rojo y negro", hex:"#111", fotos:["a.jpg"]},{color:"Negro mate", hex:"#1d1d1b", fotos:["b.jpg"]}],
      tallas:["50","53"],
      resumen:"La hermana de la Dogma.",
      desc:"Carbono T900 [asimétrico] con Ultegra Di2.",
      specs:["Cuadro Toray T900","Ruedas Fulcrum"],
      guia:{cols:["50","53"], filas:[["Estatura aprox. (cm)","169-171","175-178"],["Reach","372","386"]], nota:"Medidas en mm."} },
    { cat:"Casco", marca:"Kask", nombre:"Protone Icon", precio:"Desde $899.000", hasta:"$1.100.000",
      foto:"img/productos/kask-protone-9.jpg", resumen:"Casco aero-ventilado.", desc:"Hecho en Italia.", specs:[] },
    { cat:"Ruta", marca:"Colnago", nombre:"V5Rs", precio:"", foto:"img/productos/v5rs-1.jpg",
      resumen:"La bici de Pogačar.", desc:"Serie V.", specs:["685 g"] },
    { cat:"E-MTB", marca:"Orbea", nombre:"Wild H20", precio:"$24.499.000", test:true, outlet:true, foto:"img/x.webp", specs:[] },
  ];
  const otra = [1,2,3];
</script></html>`

const products = parseProductsFromHtml(PAGE)

test("reads every product from the page literal", () => {
  assert.equal(products.length, 4)
  assert.deepEqual(
    products.map((p) => p.nombre),
    ["F7 Ultegra Di2", "Protone Icon", "V5Rs", "Wild H20"]
  )
  assert.equal(products[0].variantes?.length, 2)
  assert.equal(products[0].guia?.filas?.length, 2)
})

test("a page without the list yields nothing instead of throwing", () => {
  assert.deepEqual(parseProductsFromHtml("<html>nada</html>"), [])
  assert.deepEqual(parseProductsFromHtml("const productos = [ {roto: "), [])
})

test("product links use the website's slug rule", () => {
  assert.equal(
    webProductUrl(products[0]),
    "https://www.bicicletasveloce.com/producto/pinarello-f7-ultegra-di2"
  )
})

test("a line carries price, offer, sizes, colours and link", () => {
  const line = formatWebProductLine(products[0])
  assert.ok(line.includes("Pinarello F7 Ultegra Di2 — $24.900.000 (antes $34.900.000, OFERTA)"))
  assert.ok(line.includes("tallas: 50, 53"))
  assert.ok(line.includes("colores: Rojo y negro, Negro mate"))
  assert.ok(line.includes("FOTO disponible"))
  assert.ok(line.endsWith("/producto/pinarello-f7-ultegra-di2"))
})

test("price ranges and quote-only products read naturally", () => {
  assert.ok(formatWebProductLine(products[1]).includes("Desde $899.000 hasta $1.100.000"))
  assert.ok(formatWebProductLine(products[2]).includes("precio segun configuracion"))
  assert.ok(formatWebProductLine(products[3]).includes("TEST RIDE"))
  assert.ok(formatWebProductLine(products[3]).includes("OUTLET"))
})

test("the model name the customer types picks that product", () => {
  assert.deepEqual(
    pickRelevantProducts(products, "que grupo trae la f7?").map((p) => p.nombre),
    ["F7 Ultegra Di2"]
  )
  assert.deepEqual(
    pickRelevantProducts(products, "tienen cascos kask?").map((p) => p.nombre),
    ["Protone Icon"]
  )
  assert.deepEqual(pickRelevantProducts(products, "hola, info"), [])
})

test("detail has specs and the height row, geometry only when asked", () => {
  const detail = formatWebProductDetail(products[0])
  assert.ok(detail.includes("Especificaciones: Cuadro Toray T900; Ruedas Fulcrum."))
  assert.ok(detail.includes("Estatura aprox. (cm) por talla → 50: 169-171, 53: 175-178"))
  assert.ok(!detail.includes("Reach"))
  assert.ok(formatWebProductDetail(products[0], "cual es el reach?").includes("Reach"))
})

test("only the products in the conversation get a Detalle line", () => {
  const lines = formatWebCatalogLines(products, "me interesa la pinarello f7")
  assert.equal(lines.length, 4)
  assert.equal(lines.filter((l) => l.includes("\n  Detalle:")).length, 1)
  assert.ok(lines[0].includes("Detalle: La hermana de la Dogma."))
})

test("the cacheable catalog list is the same whatever the customer asks", () => {
  const a = formatWebCatalogParts(products, "me interesa la pinarello f7")
  const b = formatWebCatalogParts(products, "hola, tienen cascos?")
  assert.deepEqual(a.lines, b.lines)
  assert.ok(a.lines.every((l) => !l.includes("Detalle:")))
  assert.equal(a.details.length, 1)
  assert.ok(a.details[0].includes("Detalle: La hermana de la Dogma."))
})
