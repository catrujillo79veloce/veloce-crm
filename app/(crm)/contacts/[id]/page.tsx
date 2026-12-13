import { notFound, redirect } from "next/navigation"
import Link from "next/link"
import {
  ArrowLeft,
  Phone,
  MessageCircle,
} from "lucide-react"
import {
  getContact,
  getContactInteractions,
  getContactDeals,
  getContactLeads,
  getContactNotes,
} from "@/app/actions/contacts"
import { getTeamMembers } from "@/app/actions/leads"
import { getTags } from "@/app/actions/tags"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { mergedInto } from "@/lib/contacts/merged-into"
import { ContactDetailView } from "@/components/contacts/ContactDetailView"
import MergeContactButton from "@/components/contacts/MergeContactButton"
import { Button } from "@/components/ui"
import type { CustomerBike } from "@/lib/types"
import { whatsappLink } from "@/lib/utils"

interface ContactDetailPageProps {
  params: { id: string }
}

export async function generateMetadata({ params }: ContactDetailPageProps) {
  const contact = await getContact(params.id)
  if (!contact) return { title: "Contacto no encontrado" }
  return {
    title: `${contact.first_name} ${contact.last_name} | Veloce CRM`,
  }
}

export default async function ContactDetailPage({
  params,
}: ContactDetailPageProps) {
  const supabase = createServerSupabaseClient()

  const [
    contact,
    interactionsResult,
    deals,
    leads,
    notes,
    teamMembers,
    allTags,
    bikesResp,
  ] = await Promise.all([
    getContact(params.id),
    getContactInteractions(params.id, 1, 20),
    getContactDeals(params.id),
    getContactLeads(params.id),
    getContactNotes(params.id),
    getTeamMembers(),
    getTags(),
    supabase
      .from("crm_customer_bikes")
      .select("*")
      .eq("contact_id", params.id)
      .order("created_at", { ascending: false }),
  ])

  if (!contact) {
    // A link to a copy that was merged away (an old alert, an open tab):
    // show the contact that kept its history.
    const keeper = await mergedInto(supabase, params.id)
    if (keeper) redirect(`/contacts/${keeper}`)
    notFound()
  }

  const bikes: CustomerBike[] = (bikesResp.data ?? []) as CustomerBike[]

  // None for a customer who hides their number (no phone to open).
  const waLink = whatsappLink(contact.whatsapp_phone)

  const phoneLink = contact.phone ? `tel:${contact.phone}` : null

  return (
    <div className="space-y-6">
      {/* Top bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <Link href="/contacts">
            <Button variant="ghost" size="sm" iconOnly aria-label="Volver">
              <ArrowLeft className="h-4 w-4" />
            </Button>
          </Link>
          <div>
            <h1 className="text-xl font-semibold text-gray-900">
              {contact.first_name} {contact.last_name}
            </h1>
            <p className="text-sm text-gray-500">Detalle del Contacto</p>
          </div>
        </div>

        {/* Action buttons */}
        <div className="flex items-center gap-2">
          {waLink && (
            <a href={waLink} target="_blank" rel="noopener noreferrer">
              <Button variant="secondary" size="sm">
                <MessageCircle className="h-4 w-4 text-green-600" />
                WhatsApp
              </Button>
            </a>
          )}
          {phoneLink && (
            <a href={phoneLink}>
              <Button variant="secondary" size="sm">
                <Phone className="h-4 w-4 text-blue-600" />
                Llamar
              </Button>
            </a>
          )}
          <MergeContactButton contact={contact} />
          <Link href={`/contacts/${contact.id}/edit`}>
            <Button variant="secondary" size="sm">
              Editar
            </Button>
          </Link>
        </div>
      </div>

      {/* Body */}
      <ContactDetailView
        contact={contact}
        interactions={interactionsResult.data}
        interactionCount={interactionsResult.count}
        deals={deals}
        leads={leads}
        notes={notes}
        bikes={bikes}
        teamMembers={teamMembers}
        allTags={allTags}
      />
    </div>
  )
}
