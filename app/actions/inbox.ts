"use server"

// ---------------------------------------------------------------------------
// Inbox server actions used by the live client:
//   - refreshConversations(): authoritative re-sync after a realtime gap
//   - getUnreadCount():       badge value for the sidebar / mobile nav
//   - markConversationRead(): stamps inbox_read_at when a human opens a chat
// ---------------------------------------------------------------------------

import { createServerSupabaseClient } from "@/lib/supabase/server"
import {
  readConversations,
  type ConversationSummary,
} from "@/lib/inbox/conversations"

/** Throws if the read fails, so the client keeps the list it has. */
export async function refreshConversations(): Promise<ConversationSummary[]> {
  return readConversations()
}

/**
 * Number of conversations with at least one inbound message nobody has opened
 * yet. Counts conversations, not messages — the badge answers "how many people
 * are waiting on me", which is what drives action.
 */
export async function getUnreadCount(): Promise<number> {
  const supabase = createServerSupabaseClient()

  const { data, error } = await supabase.rpc("crm_inbox_unread_count")

  if (error) {
    console.error("[Inbox] getUnreadCount error:", error)
    return 0
  }
  return typeof data === "number" ? data : 0
}

export async function markConversationRead(
  contactId: string
): Promise<{ success: boolean }> {
  const supabase = createServerSupabaseClient()

  const { error } = await supabase
    .from("crm_contacts")
    .update({ inbox_read_at: new Date().toISOString() })
    .eq("id", contactId)

  if (error) {
    console.error("[Inbox] markConversationRead error:", error)
    return { success: false }
  }
  return { success: true }
}
