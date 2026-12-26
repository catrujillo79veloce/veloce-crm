import { test } from "node:test"
import assert from "node:assert/strict"
import { topOfStage } from "./position"

function db(positions: number[]) {
  const q = {
    asc: true,
    select: () => q,
    eq: () => q,
    order: (_: string, o: { ascending: boolean }) => ((q.asc = o.ascending), q),
    limit: async (n: number) => ({
      data: [...positions]
        .sort((a, b) => (q.asc ? a - b : b - a))
        .slice(0, n)
        .map((position) => ({ position })),
    }),
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { from: () => q } as any
}

test("goes above every lead of the column", async () => {
  assert.equal(await topOfStage(db([0, 0, 2]), "contacted"), -1)
  assert.equal(await topOfStage(db([-4, 0]), "contacted"), -5)
})

test("an empty column starts at 0; a column of only high positions too", async () => {
  assert.equal(await topOfStage(db([]), "new"), 0)
  assert.equal(await topOfStage(db([7]), "new"), 0)
})
