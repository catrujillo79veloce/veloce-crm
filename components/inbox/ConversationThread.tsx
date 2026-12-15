"use client"

import { useState, useEffect, useRef, useCallback } from "react"
import {
  MessageCircle,
  MessageSquare,
  Camera,
  User,
  ExternalLink,
  Bot,
  BotOff,
  StickyNote,
  UserPlus,
  Check,
  X as XIcon,
  Megaphone,
} from "lucide-react"
import { cn, formatDateTime } from "@/lib/utils"
import { Avatar, LoadingSpinner } from "@/components/ui"
import { useToast } from "@/components/ui/Toast"
import { createClient } from "@/lib/supabase/client"
import { useLiveTable } from "@/lib/realtime/useLiveTable"
import {
  ArrivalLog,
  addArrived,
  addSent,
  mergeThread,
  rowsForBubbles,
} from "@/lib/inbox/live-merge"
import MessageComposer from "./MessageComposer"
import MessageMedia from "./MessageMedia"
import ContactTagsBar from "./ContactTagsBar"
import { assignConversation } from "@/app/actions/conversations"
import { deliveryStatusLabels } from "@/lib/whatsapp/delivery-status"
import type { MentionablePerson } from "./MentionPicker"
import type {
  Contact,
  Interaction,
  InteractionType,
  TeamMember,
} from "@/lib/types"

// ---------------------------------------------------------------------------
// Channel badge helper
// ---------------------------------------------------------------------------

function ChannelBadgeInline({ type }: { type: InteractionType }) {
  switch (type) {
    case "whatsapp_message":
      return (
        <span className="inline-flex items-center gap-1 text-xs font-medium text-green-600">
          <MessageCircle className="w-3 h-3" /> WhatsApp
        </span>
      )
    case "facebook_message":
      return (
        <span className="inline-flex items-center gap-1 text-xs font-medium text-blue-600">
          <MessageSquare className="w-3 h-3" /> Facebook
        </span>
      )
    case "instagram_message":
      return (
        <span className="inline-flex items-center gap-1 text-xs font-medium text-pink-600">
          <Camera className="w-3 h-3" /> Instagram
        </span>
      )
    default:
      return null
  }
}

// Ad attribution stored by the webhooks when the user arrives from a paid
// ad (Click-to-WhatsApp / Messenger / Instagram-Direct).
interface AdReferral {
  source_type?: string
  source_url?: string
  headline?: string
  body?: string
  image_url?: string
  thumbnail_url?: string
}

function getReferral(msg: Interaction): AdReferral | null {
  const meta = msg.channel_metadata as Record<string, unknown> | null
  const r = meta?.referral
  if (!r || typeof r !== "object") return null
  return r as AdReferral
}

// Render the note body with @mentions highlighted in amber.
function renderNoteBody(body: string) {
  const parts = body.split(/(@[A-Za-zÀ-ÿ0-9_]+)/)
  return parts.map((part, i) =>
    part.startsWith("@") ? (
      <span
        key={i}
        className="font-semibold text-amber-700 bg-amber-100 rounded px-0.5"
      >
        {part}
      </span>
    ) : (
      <span key={i}>{part}</span>
    )
  )
}

// ---------------------------------------------------------------------------
// ConversationThread
// ---------------------------------------------------------------------------

interface ConversationThreadProps {
  contact: Contact
  channelType: InteractionType
  teamMembers: MentionablePerson[]
}

export default function ConversationThread({
  contact,
  channelType,
  teamMembers,
}: ConversationThreadProps) {
  const [messages, setMessages] = useState<Interaction[]>([])
  const [loading, setLoading] = useState(true)
  const { toast } = useToast()
  const [aiEnabled, setAiEnabled] = useState<boolean>(contact.ai_enabled ?? true)
  const [togglingAi, setTogglingAi] = useState(false)
  const [assignedTo, setAssignedTo] = useState<string | null>(
    contact.assigned_to ?? null
  )
  const [assigning, setAssigning] = useState(false)
  const [assignOpen, setAssignOpen] = useState(false)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  // The contact on screen now, for a load that finishes after a switch.
  const contactIdRef = useRef(contact.id)
  contactIdRef.current = contact.id
  // Messages that came on screen and when: by realtime, so a reload read
  // meanwhile keeps them; by realtime or a reload, so a send answered after
  // its stored row showed adds no second bubble.
  const arrivalsRef = useRef(new ArrivalLog())
  // Of those, the rows that stood for a bubble already on screen: they belong
  // to a send already answered, not to the one now on its way.
  const answeredRef = useRef(new ArrivalLog())
  // What the screen shows once React draws the changes already made, read
  // outside the state updaters. Every change goes through updateMessages,
  // which applies it here at once: two realtime events in a row see each
  // other before React draws (the second "ok" must not take the first one's
  // bubble).
  const messagesRef = useRef(messages)
  const updateMessages = useCallback(
    (change: Interaction[] | ((prev: Interaction[]) => Interaction[])) => {
      const apply = typeof change === "function" ? change : () => change
      messagesRef.current = apply(messagesRef.current)
      setMessages(apply)
    },
    []
  )
  // This chat's bubbles only: right after a switch the screen may still show
  // the previous chat's.
  const bubblesOnScreen = useCallback(
    () => messagesRef.current.filter((m) => m.contact_id === contactIdRef.current),
    []
  )

  // Sync local state when the selected contact changes
  useEffect(() => {
    setAiEnabled(contact.ai_enabled ?? true)
    setAssignedTo(contact.assigned_to ?? null)
  }, [contact.id, contact.ai_enabled, contact.assigned_to])

  // Toggle AI auto-reply for this contact
  const toggleAi = async () => {
    if (togglingAi) return
    const next = !aiEnabled
    setTogglingAi(true)
    setAiEnabled(next)
    try {
      const response = await fetch(`/api/contacts/${contact.id}/toggle-ai`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      })
      const result = await response.json().catch(() => null)
      if (!result?.success) {
        setAiEnabled(!next)
        console.error("Toggle AI failed:", response.status, result?.error)
        toast(
          "error",
          response.status === 404
            ? "Este contacto ya no existe: la IA no cambió. Recarga la bandeja."
            : "No se pudo cambiar la IA. Intenta de nuevo."
        )
      } else if (result.merged_into) {
        // The contact had been merged into another copy of the customer:
        // the switch went to the one that kept the conversation.
        toast(
          "warning",
          next
            ? "Este chat se fusionó con otro: la IA quedó encendida en el contacto que quedó. Recarga la bandeja."
            : "Este chat se fusionó con otro: la IA quedó pausada en el contacto que quedó. Recarga la bandeja."
        )
      }
    } catch (e) {
      setAiEnabled(!next)
      console.error("Toggle AI error:", e)
      toast("error", "No hubo conexión: la IA no cambió. Intenta de nuevo.")
    } finally {
      setTogglingAi(false)
    }
  }

  const handleAssign = async (memberId: string | null) => {
    if (assigning) return
    setAssigning(true)
    const prev = assignedTo
    setAssignedTo(memberId)
    setAssignOpen(false)
    try {
      const result = await assignConversation(contact.id, memberId)
      if (!result.success) {
        setAssignedTo(prev)
        console.error("assignConversation failed:", result.error)
      }
    } catch (e) {
      setAssignedTo(prev)
      console.error("assignConversation error:", e)
    } finally {
      setAssigning(false)
    }
  }

  const assignedMember =
    teamMembers.find((m) => m.id === assignedTo) ?? null

  // Load messages for this contact (channel messages + internal notes).
  // Doubles as the resync callback: after a dropped websocket this pulls the
  // whole thread again instead of leaving a hole where messages should be.
  const loadMessages = useCallback(
    async (opts?: { silent?: boolean }) => {
      const supabase = createClient()
      if (!opts?.silent) setLoading(true)
      const startedAt = Date.now()

      const { data, error } = await supabase
        .from("crm_interactions")
        .select(
          `
          *,
          team_member:crm_team_members!crm_interactions_team_member_id_fkey(id, full_name, avatar_url)
        `
        )
        .eq("contact_id", contact.id)
        .in("type", [
          "whatsapp_message",
          "facebook_message",
          "instagram_message",
          "note",
        ])
        // Newest first + limit, then flipped back to chronological order.
        // Ascending + limit returned the OLDEST 200 messages, so on any long
        // conversation a reload showed a thread frozen weeks in the past and
        // the message that just arrived was nowhere to be seen.
        .order("occurred_at", { ascending: false })
        .limit(200)

      // Another conversation was opened while this one loaded: its thread
      // is not ours to fill (this component stays mounted across contacts).
      if (contactIdRef.current !== contact.id) return

      if (error) {
        console.error("Load messages error:", error)
        if (!opts?.silent) updateMessages([])
      } else {
        const rows = (data ?? [])
          .map(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (row: any) => ({ ...row, team_member: row.team_member ?? undefined })
          )
          .reverse() as Interaction[]
        // Keep what realtime delivered during the read, and the optimistic
        // bubbles the server hasn't caught up with yet.
        const arrived = arrivalsRef.current.since(startedAt)
        // Rows this read puts on screen for the first time: one may be the
        // stored row of a send still waiting for its answer (realtime down,
        // or the chat reopened mid-send), and an older read that ends later
        // must keep them all. Not the ones already shown: an old "ok" must
        // not hide the bubble of a new one.
        const shown = new Set(messagesRef.current.map((m) => m.id))
        const fresh = rows.filter((r) => !shown.has(r.id))
        arrivalsRef.current.noteAll(fresh.map((r) => r.id))
        answeredRef.current.noteAll(rowsForBubbles(bubblesOnScreen(), fresh))
        updateMessages((prev) => mergeThread(prev, rows, arrived))
      }
      setLoading(false)
    },
    [contact.id, bubblesOnScreen, updateMessages]
  )

  useEffect(() => {
    updateMessages([])
    void loadMessages()
  }, [loadMessages, updateMessages])

  // Realtime: append new messages and internal notes
  const handleInsert = useCallback(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (raw: any) => {
      const row = raw as Interaction
      const ALLOWED: InteractionType[] = [
        "whatsapp_message",
        "facebook_message",
        "instagram_message",
        "note",
      ]
      if (!ALLOWED.includes(row.type)) return
      arrivalsRef.current.note(row.id)
      if (rowsForBubbles(bubblesOnScreen(), [row]).size > 0) answeredRef.current.note(row.id)
      updateMessages((prev) => addArrived(prev, row))
    },
    [bubblesOnScreen, updateMessages]
  )

  const resync = useCallback(() => loadMessages({ silent: true }), [loadMessages])

  useLiveTable({
    channel: `thread-${contact.id}`,
    table: "crm_interactions",
    filter: `contact_id=eq.${contact.id}`,
    onInsert: handleInsert,
    onResync: resync,
    pollMs: 30_000,
  })

  // Auto-scroll to bottom when messages change
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [messages])

  // Close assign popover on outside click / Escape
  useEffect(() => {
    if (!assignOpen) return
    const close = () => setAssignOpen(false)
    window.addEventListener("click", close)
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") close()
    }
    window.addEventListener("keydown", esc)
    return () => {
      window.removeEventListener("click", close)
      window.removeEventListener("keydown", esc)
    }
  }, [assignOpen])

  const handleMessageSent = (newMessage: Interaction, sentAt: number) => {
    // Sent here, answered after the operator opened another chat: not this
    // thread's.
    if (newMessage.contact_id !== contactIdRef.current) return
    // A stored row (an internal note): a reload read before it was saved
    // must keep it.
    if (!newMessage.id.startsWith("temp-")) arrivalsRef.current.note(newMessage.id)
    // Rows that came on screen since the send started: one of them may be
    // this message's own row, which makes its bubble unnecessary. Not the
    // ones that stood for an earlier bubble.
    const answered = answeredRef.current.since(0)
    const arrivedSinceSend = new Set(
      Array.from(arrivalsRef.current.since(sentAt)).filter((id) => !answered.has(id))
    )
    updateMessages((prev) => addSent(prev, newMessage, arrivedSinceSend))
  }

  return (
    <div className="flex flex-col h-full">
      {/* Contact header */}
      <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-200 flex-shrink-0">
        <Avatar
          src={contact.avatar_url}
          firstName={contact.first_name}
          lastName={contact.last_name}
          size="md"
        />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-gray-900 truncate">
              {contact.first_name} {contact.last_name}
            </h3>
            <ChannelBadgeInline type={channelType} />
          </div>
          <p className="text-xs text-gray-500 truncate">
            {contact.whatsapp_phone || contact.phone || contact.email || ""}
          </p>
          <div className="mt-1.5">
            <ContactTagsBar contactId={contact.id} />
          </div>
        </div>

        {/* Assignment picker */}
        <div className="relative" onClick={(e) => e.stopPropagation()}>
          <button
            onClick={() => setAssignOpen((v) => !v)}
            disabled={assigning}
            title={
              assignedMember
                ? `Asignado a ${assignedMember.full_name}`
                : "Asignar a un miembro del equipo"
            }
            className={cn(
              "flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-colors border",
              assignedMember
                ? "bg-veloce-50 text-veloce-700 border-veloce-200 hover:bg-veloce-100"
                : "bg-white text-gray-500 border-gray-200 hover:bg-gray-50",
              assigning && "opacity-60 cursor-wait"
            )}
          >
            {assignedMember ? (
              <>
                <Avatar
                  src={assignedMember.avatar_url}
                  firstName={assignedMember.full_name.split(" ")[0]}
                  lastName={assignedMember.full_name.split(" ")[1] ?? ""}
                  size="xs"
                />
                <span className="truncate max-w-[7rem]">
                  {assignedMember.full_name.split(" ")[0]}
                </span>
              </>
            ) : (
              <>
                <UserPlus className="w-3.5 h-3.5" />
                Asignar
              </>
            )}
          </button>

          {assignOpen && (
            <div className="absolute right-0 top-full mt-1 z-20 w-56 bg-white border border-gray-200 rounded-lg shadow-lg overflow-hidden">
              <div className="px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-gray-400 border-b border-gray-100">
                Asignar conversación
              </div>
              <ul className="max-h-64 overflow-y-auto py-1">
                <li>
                  <button
                    onClick={() => handleAssign(null)}
                    className={cn(
                      "w-full flex items-center gap-2 px-3 py-1.5 text-left text-sm",
                      !assignedTo
                        ? "bg-gray-50 text-gray-700"
                        : "hover:bg-gray-50 text-gray-600"
                    )}
                  >
                    <XIcon className="w-3.5 h-3.5 text-gray-400" />
                    Sin asignar
                    {!assignedTo && (
                      <Check className="w-3.5 h-3.5 ml-auto text-veloce-600" />
                    )}
                  </button>
                </li>
                {teamMembers.map((m) => (
                  <li key={m.id}>
                    <button
                      onClick={() => handleAssign(m.id)}
                      className={cn(
                        "w-full flex items-center gap-2 px-3 py-1.5 text-left text-sm",
                        m.id === assignedTo
                          ? "bg-veloce-50 text-veloce-800"
                          : "hover:bg-gray-50 text-gray-700"
                      )}
                    >
                      <Avatar
                        src={m.avatar_url}
                        firstName={m.full_name.split(" ")[0]}
                        lastName={m.full_name.split(" ")[1] ?? ""}
                        size="sm"
                      />
                      <span className="truncate">{m.full_name}</span>
                      {m.id === assignedTo && (
                        <Check className="w-3.5 h-3.5 ml-auto text-veloce-600" />
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {/* AI auto-reply toggle */}
        <button
          onClick={toggleAi}
          disabled={togglingAi}
          title={
            aiEnabled
              ? "Pausar respuesta automatica de la IA para este contacto"
              : "Reanudar respuesta automatica de la IA"
          }
          className={cn(
            "flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-colors border",
            aiEnabled
              ? "bg-green-50 text-green-700 border-green-200 hover:bg-green-100"
              : "bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100",
            togglingAi && "opacity-60 cursor-wait"
          )}
        >
          {aiEnabled ? (
            <>
              <Bot className="w-3.5 h-3.5" /> IA: ON
            </>
          ) : (
            <>
              <BotOff className="w-3.5 h-3.5" /> IA pausada
            </>
          )}
        </button>

        <a
          href={`/contacts/${contact.id}`}
          className="flex items-center gap-1 text-xs text-veloce-600 hover:text-veloce-700 transition-colors"
        >
          <User className="w-3.5 h-3.5" />
          Ver perfil
          <ExternalLink className="w-3 h-3" />
        </a>
      </div>

      {/* Messages area */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3">
        {loading ? (
          <div className="flex items-center justify-center h-full">
            <LoadingSpinner size="lg" />
          </div>
        ) : messages.length === 0 ? (
          <div className="flex items-center justify-center h-full text-sm text-gray-400">
            Sin mensajes
          </div>
        ) : (
          messages.map((msg) => {
            if (msg.type === "note") {
              return <InternalNoteBubble key={msg.id} note={msg} />
            }

            const isOutbound = msg.direction === "outbound"
            const referral = !isOutbound ? getReferral(msg) : null
            // One line per part (text, product photo) that did not arrive or
            // was resent: both can fail at once.
            const delivery = isOutbound
              ? deliveryStatusLabels(msg.channel_metadata)
              : []

            return (
              <div
                key={msg.id}
                className={cn(
                  "flex",
                  isOutbound ? "justify-end" : "justify-start"
                )}
              >
                <div
                  className={cn(
                    "max-w-[75%] rounded-2xl px-4 py-2.5",
                    isOutbound
                      ? "bg-green-100 text-green-900 rounded-br-md"
                      : "bg-gray-100 text-gray-900 rounded-bl-md"
                  )}
                >
                  {isOutbound && msg.team_member && (
                    <p className="text-xs font-medium text-green-700 mb-0.5">
                      {msg.team_member.full_name}
                    </p>
                  )}

                  {/* Ad attribution banner — which pauta brought them in */}
                  {referral && (
                    <div className="mb-2 -mx-1 flex items-start gap-2 rounded-lg bg-violet-50 border border-violet-200 px-2.5 py-1.5">
                      {(referral.thumbnail_url || referral.image_url) && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={referral.thumbnail_url || referral.image_url}
                          alt="Anuncio"
                          className="w-9 h-9 rounded object-cover flex-shrink-0"
                        />
                      )}
                      <div className="min-w-0">
                        <p className="text-[11px] font-semibold text-violet-700 flex items-center gap-1">
                          <Megaphone className="w-3 h-3 flex-shrink-0" />
                          Llegó desde la pauta
                        </p>
                        {referral.headline && (
                          <p className="text-xs text-violet-900 truncate">
                            {referral.headline}
                          </p>
                        )}
                        {referral.body && (
                          <p className="text-[11px] text-violet-700/80 line-clamp-2">
                            {referral.body}
                          </p>
                        )}
                        {referral.source_url && (
                          <a
                            href={referral.source_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[11px] text-violet-600 underline hover:text-violet-800"
                          >
                            Ver anuncio
                          </a>
                        )}
                      </div>
                    </div>
                  )}

                  {msg.media_url && msg.media_type && (
                    <MessageMedia
                      url={msg.media_url}
                      type={msg.media_type}
                      mime={msg.media_mime}
                      transcription={msg.transcription}
                      visionCaption={msg.vision_caption}
                      isOutbound={isOutbound}
                    />
                  )}

                  {msg.body && (
                    <p className="text-sm whitespace-pre-wrap break-words">
                      {msg.body}
                    </p>
                  )}

                  <p
                    className={cn(
                      "text-[10px] mt-1",
                      isOutbound ? "text-green-600" : "text-gray-400"
                    )}
                  >
                    {formatDateTime(msg.occurred_at)}
                  </p>

                  {/* WhatsApp (Telnyx) reported it never reached the customer */}
                  {delivery.map((label) => (
                    <p
                      key={label.text}
                      className={cn(
                        "text-[11px] mt-0.5 font-medium",
                        label.tone === "failed" ? "text-red-600" : "text-gray-500"
                      )}
                    >
                      {label.text}
                    </p>
                  ))}
                </div>
              </div>
            )
          })
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Message composer */}
      <MessageComposer
        contact={contact}
        channelType={channelType}
        teamMembers={teamMembers}
        onMessageSent={handleMessageSent}
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Sticky-note bubble for internal notes
// ---------------------------------------------------------------------------

function InternalNoteBubble({ note }: { note: Interaction }) {
  const author = (note as Interaction & { team_member?: TeamMember }).team_member
  return (
    <div className="flex justify-center">
      <div className="max-w-[85%] rounded-xl px-3.5 py-2 bg-amber-50 border border-amber-200 shadow-sm">
        <div className="flex items-center gap-1.5 mb-1">
          <StickyNote className="w-3.5 h-3.5 text-amber-600" />
          <span className="text-[11px] font-semibold uppercase tracking-wide text-amber-700">
            Nota interna
          </span>
          {author && (
            <span className="text-[11px] text-amber-700/80">
              · {author.full_name}
            </span>
          )}
        </div>
        {note.body && (
          <p className="text-sm whitespace-pre-wrap break-words text-amber-900">
            {renderNoteBody(note.body)}
          </p>
        )}
        <p className="text-[10px] mt-1 text-amber-600/70">
          {formatDateTime(note.occurred_at)}
        </p>
      </div>
    </div>
  )
}
