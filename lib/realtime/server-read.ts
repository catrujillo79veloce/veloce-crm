// ---------------------------------------------------------------------------
// A read through a server action, made from a live screen (a resync, the
// unread badge). Next 14.2 has two ways of not answering properly:
//
//   - When the response is not a React Server Component payload, the action
//     resolves with `undefined` instead of rejecting. That is a 504 from
//     Vercel, or the middleware sending the request to /login when Supabase
//     Auth or the database is down: exactly when the database has trouble.
//     The inbox fed that `undefined` to its list and the whole page went to
//     "Application error" until a reload.
//   - An action waiting in Next's queue behind another one never settles if a
//     navigation arrives meanwhile. A resync that never ends holds every later
//     resync and the safety poll (live-channel waits for it).
//
// serverRead turns both into a rejection the caller already handles.
//
// What it does not do: take the read out of Next's queue. Actions run one at
// a time and the deadline counts from the call, so time spent waiting behind
// another action counts too, and a read given up on still runs when its turn
// comes, for nobody. That costs no more than before (one action in flight at
// a time); the screen keeps what it shows and the next poll tries again.
// ---------------------------------------------------------------------------

/** Far longer than a read takes, even on a slow day (5–18 s were seen). */
export const SERVER_READ_TIMEOUT_MS = 25_000

export async function serverRead<T>(
  read: () => Promise<T>,
  isValid: (value: unknown) => boolean,
  what: string,
  timeoutMs = SERVER_READ_TIMEOUT_MS
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const value = await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what}: no answer in ${Math.round(timeoutMs / 1000)} s`)),
          timeoutMs
        )
      }),
    ])
    if (!isValid(value)) throw new Error(`${what}: the answer was not what was asked for`)
    return value
  } finally {
    clearTimeout(timer)
  }
}

export const isNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value)
