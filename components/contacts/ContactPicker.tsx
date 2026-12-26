"use client"

import { useEffect, useState } from "react"
import { X } from "lucide-react"
import { Input } from "@/components/ui"

export interface PickedContact {
  id: string
  first_name: string
  last_name: string
  email?: string | null
  phone?: string | null
}

interface ContactPickerProps {
  value: PickedContact | null
  onChange: (contact: PickedContact | null) => void
  locale?: "es" | "en"
}

const nameOf = (c: PickedContact) => `${c.first_name} ${c.last_name}`.trim()

/**
 * Finds a contact by typing. It replaces a dropdown that made Leads and Tasks
 * download every contact on each visit — and that, past the database's 1,000
 * row cap, silently left the rest out.
 */
export function ContactPicker({ value, onChange, locale = "es" }: ContactPickerProps) {
  const es = locale === "es"
  const [query, setQuery] = useState("")
  const [results, setResults] = useState<PickedContact[]>([])
  const [state, setState] = useState<"idle" | "searching" | "done" | "error">("idle")

  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) {
      setResults([])
      setState("idle")
      return
    }
    const ctl = new AbortController()
    setState("searching")
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/contacts/search?q=${encodeURIComponent(q)}`, {
          signal: ctl.signal,
        })
        const body = await res.json()
        if (!body?.success) throw new Error(body?.error)
        setResults(
          (body.items as (PickedContact & { status: string })[]).filter(
            (c) => c.status === "active"
          )
        )
        setState("done")
      } catch {
        if (!ctl.signal.aborted) {
          setResults([])
          setState("error")
        }
      }
    }, 300)
    return () => {
      clearTimeout(timer)
      ctl.abort()
    }
  }, [query])

  if (value) {
    return (
      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-gray-700">
          {es ? "Contacto" : "Contact"}
        </span>
        <div className="flex h-9 items-center gap-2 rounded-lg border border-gray-300 bg-gray-50 px-3 text-sm text-gray-900">
          <span className="flex-1 truncate">{nameOf(value)}</span>
          <button
            type="button"
            onClick={() => onChange(null)}
            className="rounded p-1 text-gray-400 hover:text-gray-600"
            aria-label={es ? "Quitar contacto" : "Remove contact"}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-1.5">
      <Input
        label={es ? "Contacto" : "Contact"}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={es ? "Escribe el nombre o el teléfono…" : "Type a name or phone…"}
        autoComplete="off"
      />
      {state === "searching" && (
        <p className="text-xs text-gray-500">{es ? "Buscando…" : "Searching…"}</p>
      )}
      {state === "error" && (
        <p className="text-xs text-red-600">
          {es ? "No se pudo buscar. Intenta de nuevo." : "Search failed. Try again."}
        </p>
      )}
      {state === "done" && results.length === 0 && (
        <p className="text-xs text-gray-500">
          {es ? "No aparece nadie con eso." : "Nobody matches."}
        </p>
      )}
      {results.length > 0 && (
        <ul className="max-h-48 divide-y divide-gray-100 overflow-y-auto rounded-lg border border-gray-200">
          {results.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => {
                  onChange(c)
                  setQuery("")
                }}
                className="block w-full px-3 py-2 text-left text-sm text-gray-900 hover:bg-gray-50"
              >
                {nameOf(c)}
                {(c.phone || c.email) && (
                  <span className="ml-1 text-xs text-gray-500">{c.phone || c.email}</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
