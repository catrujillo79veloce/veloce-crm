"use client"

// ---------------------------------------------------------------------------
// When a CRM screen throws while rendering. Without this file Next shows a
// blank "Application error" page until a reload; here the menu stays and the
// screen can be tried again.
// ---------------------------------------------------------------------------

import { useEffect, useTransition } from "react"
import { useRouter } from "next/navigation"

export default function CRMError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  const router = useRouter()
  const [retrying, startTransition] = useTransition()

  useEffect(() => {
    console.error("[CRM] screen error:", error)
  }, [error])

  const retry = () => {
    if (retrying) return
    // An error from the browser only needs the screen drawn again. One from
    // the server (it carries a digest) needs the server asked again, which
    // reset() alone does not do. Without a connection that ask would make
    // Next reload the whole page into the browser's offline page: draw again
    // instead, and the box stays.
    if (!error.digest || !navigator.onLine) {
      reset()
      return
    }
    startTransition(() => {
      router.refresh()
      reset()
    })
  }

  return (
    <div className="flex flex-col items-center justify-center gap-4 py-16 text-center">
      <p className="text-base font-medium text-gray-900">Algo falló al mostrar esta pantalla.</p>
      <p className="text-sm text-gray-500">
        Si estabas guardando algo, revisa que haya quedado antes de repetirlo.
      </p>
      <div className="flex gap-3">
        <button
          type="button"
          onClick={retry}
          disabled={retrying}
          className="rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-700 disabled:opacity-60 disabled:cursor-wait"
        >
          {retrying ? "Reintentando…" : "Reintentar"}
        </button>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
        >
          Recargar la página
        </button>
      </div>
    </div>
  )
}
