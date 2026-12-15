"use client"

// ---------------------------------------------------------------------------
// When a CRM screen throws while rendering. Without this file Next shows a
// blank "Application error" page until a reload; here the menu stays and the
// screen can be tried again.
// ---------------------------------------------------------------------------

import { useEffect } from "react"

export default function CRMError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    console.error("[CRM] screen error:", error)
  }, [error])

  return (
    <div className="flex flex-col items-center justify-center gap-4 py-16 text-center">
      <p className="text-base font-medium text-gray-900">Algo falló al mostrar esta pantalla.</p>
      <p className="text-sm text-gray-500">Los mensajes y los datos no se perdieron.</p>
      <div className="flex gap-3">
        <button
          type="button"
          onClick={reset}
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
