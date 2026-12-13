// ---------------------------------------------------------------------------
// Whether two contacts can be merged, for the merge dialog to say before the
// user tries.
//
// crm_merge_contacts keeps one WhatsApp, one Instagram and one Facebook per
// contact: when both contacts have one of them and they differ, it refuses the
// merge (22023 "los contactos tienen X diferentes") and nothing changes. An
// identifier only one of them has is kept (it fills the survivor's). So the
// dialog says up front that such a pair can't be merged, why, and the way out
// when there is one, and does not offer the merge.
// ---------------------------------------------------------------------------

import { whatsappKey } from "@/lib/contacts/identity"

export interface ContactIdentifiers {
  whatsapp_phone?: string | null
  instagram_id?: string | null
  facebook_id?: string | null
}

export type IdentifierChannel = "WhatsApp" | "Instagram" | "Facebook"

export interface LostIdentifier {
  channel: IdentifierChannel
  /** The removed contact's value, which differs from the survivor's. */
  value: string
}

function filled(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

/**
 * The identifiers of `removed` that differ from the survivor's own: when there
 * is any, crm_merge_contacts refuses the merge.
 */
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

/**
 * Why two contacts with these different identifiers can't be merged, and the
 * way out when there is one; null when nothing differs. The dialog shows it
 * instead of the merge, and the 409 of a refused merge says the same
 * (lib/contacts/merge-errors.ts).
 *
 * Two Instagram or Facebook accounts are two chats the CRM can't edit away,
 * so they never merge. A WhatsApp can be removed from one of the two in
 * Editar; that is only worth saying when nothing else blocks the merge.
 */
export function mergeBlockedMessage(channels: readonly IdentifierChannel[]): string | null {
  const accounts = channels.filter(
    (channel, i) => channel !== "WhatsApp" && channels.indexOf(channel) === i
  )
  if (accounts.length > 0) {
    return `Son dos cuentas de ${accounts.join(" y ")} distintas, cada una con su chat; no se pueden fusionar.`
  }
  if (channels.includes("WhatsApp")) {
    return (
      "No se pueden fusionar. Tienen WhatsApp diferentes. Si es la misma persona, " +
      "quítale el WhatsApp que ya no usa a uno de los dos (en Editar) y vuelve a intentar."
    )
  }
  return null
}
