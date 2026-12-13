import { notFound, redirect } from "next/navigation"
import { getContact } from "@/app/actions/contacts"
import { createServerSupabaseClient } from "@/lib/supabase/server"
import { mergedInto } from "@/lib/contacts/merged-into"
import { ContactFormWrapper } from "./ContactFormWrapper"

interface EditContactPageProps {
  params: { id: string }
}

export async function generateMetadata({ params }: EditContactPageProps) {
  const contact = await getContact(params.id)
  if (!contact) return { title: "Contacto no encontrado" }
  return {
    title: `Editar ${contact.first_name} ${contact.last_name} | Veloce CRM`,
  }
}

export default async function EditContactPage({
  params,
}: EditContactPageProps) {
  const contact = await getContact(params.id)
  if (!contact) {
    // Merged away: edit the contact that kept its history.
    const keeper = await mergedInto(createServerSupabaseClient(), params.id)
    if (keeper) redirect(`/contacts/${keeper}/edit`)
    notFound()
  }

  return <ContactFormWrapper contact={contact} />
}
