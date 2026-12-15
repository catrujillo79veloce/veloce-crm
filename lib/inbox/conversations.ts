// ---------------------------------------------------------------------------
// Inbox conversation query — shared by the /inbox page (SSR) and the
// refreshConversations server action (used to re-sync the client after a
// realtime disconnect, tab focus or network recovery).
//
// Keeping a single source of truth here means the live list can never drift
// from what a full page load would render.
//
// Server-only: this module imports the cookie-backed Supabase client. Client
// components take the types and the unread rule from ./shared instead.
// ---------------------------------------------------------------------------

import { createServerSupabaseClient } from "@/lib/supabase/server"
import {
  INBOX_MESSAGE_TYPES,
  isUnread,
  type ConversationSummary,
} from "@/lib/inbox/shared"
import type { Contact, Interaction } from "@/lib/types"

export type { ConversationSummary }
export { INBOX_MESSAGE_TYPES, isUnread }

/**
 * Most recent messaging interaction per contact, newest conversation first,
 * with its unread count — computed in SQL (crm_inbox_conversations) so the
 * browser receives one row per conversation instead of thousands of messages.
 * An empty list if the query fails (the page still renders).
 */
export async function getConversations(
  limit = 500
): Promise<ConversationSummary[]> {
  return (await queryConversations(limit)) ?? []
}

/**
 * The same read, but a failed query throws. A resync uses this one: an empty
 * list would replace the whole inbox on screen with "no conversations" (and
 * close the open chat, losing what was being typed) every time the database
 * had a bad moment.
 */
export async function readConversations(
  limit = 500
): Promise<ConversationSummary[]> {
  const rows = await queryConversations(limit)
  if (!rows) throw new Error("crm_inbox_conversations failed")
  return rows
}

/** null if the query failed. */
async function queryConversations(
  limit: number
): Promise<ConversationSummary[] | null> {
  const supabase = createServerSupabaseClient()

  const { data, error } = await supabase.rpc("crm_inbox_conversations", {
    p_limit: limit,
  })

  if (error) {
    console.error("[Inbox] getConversations error:", error)
    return null
  }

  return ((data ?? []) as {
    contact: Contact
    last_interaction: Interaction
    unread_count: number
  }[]).map((row) => ({
    contact: row.contact,
    lastInteraction: row.last_interaction,
    unreadCount: row.unread_count ?? 0,
  }))
}
