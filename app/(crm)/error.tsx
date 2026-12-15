"use client"

// ---------------------------------------------------------------------------
// When a CRM screen throws while rendering. Without this file Next shows a
// blank "Application error" page until a reload; here the menu stays and the
// screen can be tried again.
// ---------------------------------------------------------------------------

import { startTransition, useEffect } from "react"
import { useRouter } from "next/navigation"

export default function CRMError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  const router = useRouter()

  useEffect(() => {
    console.error("[CRM] screen error:", error)
  }, [error])

  // reset() alone only draws again what the browser already has: enough when
  // the error came from the browser, not when the server's part of the screen
  // failed. Asking the server again covers both.
  const retry = () =>
    startTransition(() => {
      router.refresh()
      reset()
    })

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
          className="rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-700"
        >
          Reintentar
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
