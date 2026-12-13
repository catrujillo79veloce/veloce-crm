// ---------------------------------------------------------------------------
// What a merge does NOT keep, for the merge dialog to say before it happens.
//
// crm_merge_contacts moves all the history of the removed contact, but each
// identifier (WhatsApp, Instagram, Facebook) is kept only once: the survivor's
// when it has one, the removed contact's only to fill an empty one. A
// different WhatsApp / Instagram / Facebook of the removed contact is lost:
// it stays only in the merge log. When the customer writes from it again, a
// new contact is created, without the "No contactar" or the switched-off bot
// of the merged one, and the inbox answers the old messages through the
// survivor's identifier.
// ---------------------------------------------------------------------------

import { whatsappKey } from "@/lib/contacts/identity"

export interface ContactIdentifiers {
  whatsapp_phone?: string | null
  instagram_id?: string | null
  facebook_id?: string | null
}

export interface LostIdentifier {
  channel: "WhatsApp" | "Instagram" | "Facebook"
  /** The removed contact's value, which the merge drops. */
  value: string
}

function filled(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

/** The identifiers of `removed` that differ from the survivor's own, so are dropped. */
export function identifiersLostInMerge(
  keeper: ContactIdentifiers,
  removed: ContactIdentifiers
): LostIdentifier[] {
  const lost: LostIdentifier[] = []

  const keeperKey = whatsappKey(keeper.whatsapp_phone)
  const removedKey = whatsappKey(removed.whatsapp_phone)
  if (keeperKey && removedKey && keeperKey !== removedKey) {
    lost.push({ channel: "WhatsApp", value: filled(removed.whatsapp_phone) ?? removedKey })
  }

  for (const [channel, column] of [
    ["Instagram", "instagram_id"],
    ["Facebook", "facebook_id"],
  ] as const) {
    const kept = filled(keeper[column])
    const dropped = filled(removed[column])
    if (kept && dropped && kept !== dropped) lost.push({ channel, value: dropped })
  }
  return lost
}

/** The warning the dialog shows (and repeats in its confirmation), or null. */
export function lostIdentifiersWarning(
  lost: LostIdentifier[],
  removedName: string,
  keeperName: string
): string | null {
  if (lost.length === 0) return null
  const list = lost.map((l) => `el ${l.channel} ${l.value}`).join(", ")
  return (
    `No se conserva ${list} de "${removedName}": "${keeperName}" se queda con el suyo. ` +
    `Si el cliente vuelve a escribir desde ahí, se creará un contacto nuevo que no hereda "No contactar" ni la IA apagada, ` +
    `y las respuestas a este chat saldrán por los datos de "${keeperName}".`
  )
}
