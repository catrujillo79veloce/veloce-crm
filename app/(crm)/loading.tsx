import { LoadingSpinner } from "@/components/ui/LoadingSpinner"

// Shown the instant a section is tapped, while the server gathers its data.
// Without it the old screen stayed put and the tap looked ignored.
//
// The sections with inner pages (contacts, deals, analytics, settings)
// re-export this file: this one only appears when the SECTION changes, not
// when moving inside one.
export default function Loading() {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-24">
      <LoadingSpinner size="lg" />
      <p className="text-sm text-gray-500">Cargando…</p>
    </div>
  )
}
