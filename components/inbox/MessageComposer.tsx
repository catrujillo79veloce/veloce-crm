"use client"

import { useState, useRef, useCallback, useEffect } from "react"
import {
  Send,
  MessageCircle,
  MessageSquare,
  Camera,
  AlertCircle,
  Sparkles,
  Paperclip,
  X,
  Loader2,
  FileText,
  StickyNote,
  AtSign,
  Mic,
  Square,
  Trash2,
} from "lucide-react"
import { cn } from "@/lib/utils"
import CannedResponsesPicker from "./CannedResponsesPicker"
import ProductPickerPopover, { type PickedProduct } from "./ProductPickerPopover"
import EmojiPicker from "./EmojiPicker"
import MentionPicker, { type MentionablePerson } from "./MentionPicker"
import { Package, Smile } from "lucide-react"
import { addInternalNote } from "@/app/actions/conversations"
import { useToast } from "@/components/ui/Toast"
import {
  pickVoiceMime,
  baseMime,
  voiceFilename,
  formatDuration,
} from "@/lib/inbox/voice-recording"

const MAX_VOICE_SECONDS = 300
import type {
  CannedResponse,
  Contact,
  Interaction,
  InteractionType,
} from "@/lib/types"

// ---------------------------------------------------------------------------
// Channel support map
// ---------------------------------------------------------------------------

const CHANNEL_CONFIG: Record<
  string,
  { label: string; icon: React.ElementType; color: string; canSend: boolean }
> = {
  whatsapp_message: {
    label: "WhatsApp",
    icon: MessageCircle,
    color: "text-green-500",
    canSend: true,
  },
  facebook_message: {
    label: "Facebook",
    icon: MessageSquare,
    color: "text-blue-600",
    canSend: true,
  },
  instagram_message: {
    label: "Instagram",
    icon: Camera,
    color: "text-pink-500",
    canSend: true,
  },
}

// ---------------------------------------------------------------------------
// MessageComposer
// ---------------------------------------------------------------------------

interface MessageComposerProps {
  contact: Contact
  channelType: InteractionType
  teamMembers: MentionablePerson[]
  /** `sentAt`: when the send started (Date.now()). */
  onMessageSent: (message: Interaction, sentAt: number) => void
}

type Mode = "message" | "note"

const WAIT_FOR_UPLOAD = "Espera a que termine de subir el archivo y vuelve a enviar: todavía no ha salido nada."
// A permission prompt left unanswered must not keep the buttons locked.
const MIC_OPEN_TIMEOUT_MS = 10_000

export default function MessageComposer({
  contact,
  channelType,
  teamMembers,
  onMessageSent,
}: MessageComposerProps) {
  const [mode, setMode] = useState<Mode>("message")
  const [text, setText] = useState("")
  const [sending, setSending] = useState(false)
  const [error, setError] = useState("")
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerFilter, setPickerFilter] = useState("")
  const [uploading, setUploading] = useState(false)
  const [productPickerOpen, setProductPickerOpen] = useState(false)
  const [emojiOpen, setEmojiOpen] = useState(false)
  const [mentionOpen, setMentionOpen] = useState(false)
  const [mentionQuery, setMentionQuery] = useState("")
  const [mentionedIds, setMentionedIds] = useState<Set<string>>(new Set())
  const mentionStartRef = useRef<number | null>(null)
  const [signature, setSignature] = useState<{ text: string; enabled: boolean }>({
    text: "",
    enabled: false,
  })
  const [attachment, setAttachment] = useState<{
    url: string
    mime: string
    kind: string
    filename: string
  } | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // The chat open now: the composer stays mounted when another chat opens.
  const contactIdRef = useRef(contact.id)
  contactIdRef.current = contact.id
  // On a phone, going back to the list closes the chat, composer included.
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const { toast } = useToast()
  // After a send, the cursor goes back to the box once it is unlocked
  // (focus on a disabled box does nothing). Only if the operator has not
  // moved on to another field meanwhile: what they type in the search box
  // must not land in the chat.
  const refocusRef = useRef(false)
  useEffect(() => {
    if (sending || !refocusRef.current) return
    refocusRef.current = false
    const box = textareaRef.current
    const active = document.activeElement
    if (active && active !== document.body && active !== box) return
    box?.focus()
  }, [sending])
  // An upload belongs to the chat it started in: when it ends with another
  // chat open (or, on a phone, none), its file must not land in that box.
  const uploadTarget = useCallback(() => {
    const forContact = contact.id
    return {
      stillHere: () => mountedRef.current && contactIdRef.current === forContact,
      name: [contact.first_name, contact.last_name].filter(Boolean).join(" ") || "el otro cliente",
    }
  }, [contact.id, contact.first_name, contact.last_name])
  // The "wait for the upload" notice lasts as long as the upload. Cleared
  // here, once the screen shows it ended, and not when the upload ends: an
  // Enter pressed in that instant is handled by the handleSend drawn before,
  // which still sees the upload and would put the notice back.
  useEffect(() => {
    if (!uploading) setError((e) => (e === WAIT_FOR_UPLOAD ? "" : e))
  }, [uploading])
  // The failure of the upload under way, if it failed: the only error the
  // "wait" notice gives way to. Older errors (a send that failed before) do.
  const uploadErrorRef = useRef("")
  const [recording, setRecording] = useState(false)
  // While the browser opens the microphone (with the permission prompt, it
  // can take seconds): it counts as recording for the buttons that attach.
  const [micOpening, setMicOpening] = useState(false)
  // Each tap on the microphone is an attempt; a newer number drops the one
  // still opening (another chat opened, the chat closed, no answer in time).
  const micAttemptRef = useRef(0)
  const dropMicAttempt = useCallback(() => {
    micAttemptRef.current += 1
    setMicOpening(false)
  }, [])
  const [recordSeconds, setRecordSeconds] = useState(0)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const recordChunksRef = useRef<Blob[]>([])
  const recordCancelledRef = useRef(false)
  const recordTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const channel = CHANNEL_CONFIG[channelType] ?? CHANNEL_CONFIG.whatsapp_message
  const ChannelIcon = channel.icon
  const isNote = mode === "note"

  // Load the optional manual-message signature once
  useEffect(() => {
    fetch("/api/settings/signature", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        if (d?.success && d.enabled && d.text) {
          setSignature({ text: d.text, enabled: true })
        }
      })
      .catch(() => {})
  }, [])

  // Reset transient state when switching modes
  useEffect(() => {
    setError("")
    setMentionOpen(false)
    setPickerOpen(false)
    setProductPickerOpen(false)
    setEmojiOpen(false)
  }, [mode])

  const insertEmoji = useCallback(
    (emoji: string) => {
      const el = textareaRef.current
      if (!el) {
        setText((t) => t + emoji)
        return
      }
      const start = el.selectionStart ?? text.length
      const end = el.selectionEnd ?? text.length
      const next = text.slice(0, start) + emoji + text.slice(end)
      setText(next)
      setTimeout(() => {
        el.focus()
        const pos = start + emoji.length
        el.setSelectionRange(pos, pos)
      }, 0)
    },
    [text]
  )

  const handlePickProduct = useCallback((p: PickedProduct) => {
    const fmt = (n: number) => "$" + Number(n).toLocaleString("es-CO")
    const name = `${p.brand ? p.brand + " " : ""}${p.name}`
    const priceLine = p.sale_price
      ? `🔥 OFERTA: ${fmt(p.sale_price)} (antes ${fmt(p.price)})`
      : `💰 ${fmt(p.price)}`
    const lines = [`🚲 ${name}`, priceLine]
    if (p.external_url) lines.push(p.external_url)
    lines.push("¿Te interesa? Escríbenos o pásate por Veloce El Poblado 🙌")

    setText(lines.join("\n"))
    if (p.image_url) {
      setAttachment({
        url: p.image_url,
        mime: "image/jpeg",
        kind: "image",
        filename: `${p.name}.jpg`,
      })
    }
    setProductPickerOpen(false)
    setTimeout(() => textareaRef.current?.focus(), 0)
  }, [])

  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0]
      if (file) {
        const target = uploadTarget()
        const failedUpload = (message: string) => {
          if (target.stillHere()) {
            uploadErrorRef.current = message
            setError(message)
          } else toast("error", `No se pudo subir el archivo para ${target.name}: ${message}.`)
        }
        setError("")
        setProductPickerOpen(false)
        uploadErrorRef.current = ""
        setUploading(true)
        try {
          const fd = new FormData()
          fd.append("file", file)
          fd.append("contactId", contact.id)
          const resp = await fetch("/api/media/upload", { method: "POST", body: fd })
          const data = await resp.json()
          if (!resp.ok) {
            failedUpload(data.error || "Error subiendo el archivo")
          } else if (!target.stillHere()) {
            toast(
              "warning",
              `El archivo para ${target.name} no quedó adjunto porque cambiaste de chat. Abre su chat y adjúntalo de nuevo.`
            )
          } else {
            setAttachment({
              url: data.url,
              mime: data.mime,
              kind: data.kind,
              filename: data.filename,
            })
          }
        } catch {
          failedUpload("Error subiendo el archivo")
        } finally {
          setUploading(false)
        }
      }
      if (fileInputRef.current) fileInputRef.current.value = ""
    },
    [contact.id, uploadTarget, toast]
  )

  // -------------------------------------------------------------------------
  // Voice note recording
  // -------------------------------------------------------------------------

  const uploadVoiceNote = useCallback(
    async (blob: Blob, mime: string) => {
      const target = uploadTarget()
      const failedUpload = (message: string) => {
        if (target.stillHere()) {
          uploadErrorRef.current = message
          setError(message)
        } else toast("error", `No se pudo subir la nota de voz para ${target.name}: ${message}.`)
      }
      uploadErrorRef.current = ""
      setUploading(true)
      try {
        const type = baseMime(mime)
        const file = new File([blob], voiceFilename(type), { type })
        const fd = new FormData()
        fd.append("file", file)
        fd.append("contactId", contact.id)
        const resp = await fetch("/api/media/upload", { method: "POST", body: fd })
        const data = await resp.json()
        if (!resp.ok) {
          failedUpload(data.error || "Error subiendo la nota de voz")
        } else if (!target.stillHere()) {
          toast(
            "warning",
            `La nota de voz para ${target.name} no quedó adjunta porque cambiaste de chat. Abre su chat y grábala de nuevo.`
          )
        } else {
          setAttachment({
            url: data.url,
            mime: type,
            kind: "audio",
            filename: data.filename,
          })
        }
      } catch {
        failedUpload("Error subiendo la nota de voz")
      } finally {
        setUploading(false)
      }
    },
    [contact.id, uploadTarget, toast]
  )

  const stopRecordTimer = useCallback(() => {
    if (recordTimerRef.current) {
      clearInterval(recordTimerRef.current)
      recordTimerRef.current = null
    }
  }, [])

  const startRecording = useCallback(async () => {
    setError("")
    if (
      typeof window === "undefined" ||
      typeof MediaRecorder === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      setError("Este navegador no permite grabar audio. Adjunta el audio con el clip.")
      return
    }
    const mime = pickVoiceMime((m) => MediaRecorder.isTypeSupported(m))
    if (!mime) {
      setError(
        "Este navegador graba en un formato que WhatsApp no recibe. Actualiza el navegador o usa Safari / Chrome reciente."
      )
      return
    }
    // The voice note takes the attachment's place: a product picked now
    // would be lost.
    setProductPickerOpen(false)
    const attempt = ++micAttemptRef.current
    const current = () => micAttemptRef.current === attempt
    setMicOpening(true)
    const giveUp = setTimeout(() => {
      if (!current()) return
      dropMicAttempt()
      setError(
        "El navegador no abrió el micrófono. Si te pidió permiso, acéptalo y toca el micrófono otra vez."
      )
    }, MIC_OPEN_TIMEOUT_MS)
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      clearTimeout(giveUp)
      if (current()) {
        setMicOpening(false)
        setError("No hay permiso para usar el micrófono. Actívalo en el navegador e intenta de nuevo.")
      }
      return
    }
    clearTimeout(giveUp)
    // Dropped while it opened: the microphone is closed again, nothing is
    // recorded (it would record for a chat that is no longer open).
    if (!current()) {
      stream.getTracks().forEach((t) => t.stop())
      return
    }
    // Drawn together with setRecording(true) below: no gap in between.
    setMicOpening(false)
    try {
      const recorder = new MediaRecorder(stream, { mimeType: mime })
      recordChunksRef.current = []
      recordCancelledRef.current = false
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) recordChunksRef.current.push(ev.data)
      }
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop())
        stopRecordTimer()
        setRecording(false)
        recorderRef.current = null
        const chunks = recordChunksRef.current
        recordChunksRef.current = []
        if (recordCancelledRef.current) return
        const blob = new Blob(chunks, { type: baseMime(mime) })
        if (blob.size === 0) {
          setError("No se grabó audio. Intenta de nuevo.")
          return
        }
        void uploadVoiceNote(blob, mime)
      }
      recorderRef.current = recorder
      recorder.start()
      setRecordSeconds(0)
      setRecording(true)
      const startedAt = Date.now()
      recordTimerRef.current = setInterval(() => {
        const secs = Math.floor((Date.now() - startedAt) / 1000)
        setRecordSeconds(secs)
        if (secs >= MAX_VOICE_SECONDS && recorderRef.current?.state === "recording") {
          recorderRef.current.stop()
        }
      }, 250)
    } catch {
      stream.getTracks().forEach((t) => t.stop())
      setError("No se pudo iniciar la grabación.")
    }
  }, [stopRecordTimer, uploadVoiceNote, dropMicAttempt])

  const finishRecording = useCallback((cancel: boolean) => {
    const recorder = recorderRef.current
    if (!recorder || recorder.state === "inactive") return
    recordCancelledRef.current = cancel
    recorder.stop()
  }, [])

  // Stop the microphone if the composer unmounts or the contact changes.
  useEffect(() => {
    return () => {
      // One still opening is dropped too.
      dropMicAttempt()
      const recorder = recorderRef.current
      if (recorder && recorder.state !== "inactive") {
        recordCancelledRef.current = true
        recorder.stop()
      }
    }
  }, [contact.id, dropMicAttempt])

  // -------------------------------------------------------------------------
  // Mention autocomplete
  // -------------------------------------------------------------------------

  const detectMentionToken = useCallback(
    (value: string, cursor: number) => {
      const before = value.slice(0, cursor)
      // Token: "@..." preceded by start-of-text or whitespace, until cursor
      const m = /(?:^|\s)@([A-Za-zÀ-ÿ0-9_]*)$/.exec(before)
      if (!m) return null
      // m[1] is the partial query (may be empty if just typed "@")
      return { start: cursor - m[1].length - 1, query: m[1] }
    },
    []
  )

  const handlePickMention = useCallback(
    (member: MentionablePerson) => {
      const el = textareaRef.current
      const cursor = el?.selectionStart ?? text.length
      const start = mentionStartRef.current ?? cursor
      const firstName = member.full_name.split(" ")[0] ?? member.full_name
      const before = text.slice(0, start)
      const after = text.slice(cursor)
      const insertion = `@${firstName} `
      const newText = before + insertion + after
      setText(newText)
      setMentionedIds((prev) => new Set(prev).add(member.id))
      setMentionOpen(false)
      mentionStartRef.current = null
      setTimeout(() => {
        const pos = before.length + insertion.length
        el?.focus()
        el?.setSelectionRange(pos, pos)
      }, 0)
    },
    [text]
  )

  // -------------------------------------------------------------------------
  // Send / Save
  // -------------------------------------------------------------------------

  const handleSend = useCallback(async () => {
    const trimmed = text.trim()
    if (sending) return
    // Like the Send button: not while a file is still uploading (Enter would
    // send the text without it). Said, so it is not taken for sent. A note
    // carries no file, so it does not wait. The upload's own failure, shown
    // in this same instant, is kept: it says more.
    if (uploading && !isNote) {
      setError((e) => (e && e === uploadErrorRef.current ? e : WAIT_FOR_UPLOAD))
      return
    }
    if (!trimmed && (isNote || !attachment)) return
    setError("")
    // What goes out is what the box holds now: nothing may change it on the
    // way (the box and every button that writes in it are locked while
    // sending), so the menus that could are closed.
    setPickerOpen(false)
    setProductPickerOpen(false)
    setEmojiOpen(false)
    setMentionOpen(false)
    const sentTo = contact.id
    const sentToName =
      [contact.first_name, contact.last_name].filter(Boolean).join(" ") || "el otro cliente"
    const sentAt = Date.now()
    const sentText = text
    const sentAttachment = attachment
    const sentMentions = mentionedIds
    const stillOpen = () => mountedRef.current && contactIdRef.current === sentTo
    // The composer stays mounted when another chat opens, and its box with
    // it. What was written for this customer must not stay there, ready to
    // go to the next one: empty it of that, and only that.
    // A note carries no file: one attached in Mensaje stays there for the
    // next message.
    const clearSent = () => {
      setText((t) => (t === sentText ? "" : t))
      if (!isNote) setAttachment((a) => (a === sentAttachment ? null : a))
      setMentionedIds((m) => (m === sentMentions ? new Set() : m))
    }
    // Shown under the box when the chat is still open; when another one is,
    // a notice that names the customer, so it is not read as this chat's.
    // `unknown`: the connection broke, so whether it went out is not known.
    const failed = (message: string, unknown = false) => {
      if (stillOpen()) {
        setError(
          !unknown
            ? message
            : isNote
              ? "Se cortó la conexión: puede que la nota sí se haya guardado. Revisa la conversación antes de repetirla."
              : "Se cortó la conexión: puede que el mensaje sí haya salido. Revisa la conversación antes de reenviarlo."
        )
        return
      }
      clearSent()
      toast(
        "error",
        isNote
          ? unknown
            ? `Se cortó la conexión mientras se guardaba la nota de ${sentToName}: puede que no se haya guardado. Abre su chat y revisa antes de repetirla.`
            : `No se guardó la nota de ${sentToName}: ${message}. Abre su chat y vuelve a escribirla.`
          : unknown
            ? `Se cortó la conexión mientras se enviaba el mensaje a ${sentToName}: puede que no le haya llegado. Abre su chat y revisa antes de repetirlo.`
            : `No se envió el mensaje a ${sentToName}: ${message}. Abre su chat y vuelve a escribirlo.`
      )
    }

    if (isNote) {
      setSending(true)
      try {
        const result = await addInternalNote(
          contact.id,
          trimmed,
          Array.from(mentionedIds)
        )
        if (result?.success && result.interaction) {
          onMessageSent(result.interaction, sentAt)
          clearSent()
        } else {
          failed(result?.error || "No se pudo guardar la nota")
        }
      } catch {
        failed("Error de conexión", true)
      } finally {
        if (stillOpen()) refocusRef.current = true
        setSending(false)
      }
      return
    }

    // Outgoing channel message
    const outgoing =
      trimmed && signature.enabled && signature.text
        ? `${trimmed}\n\n${signature.text}`
        : trimmed

    const apiEndpoint =
      channelType === "whatsapp_message"
        ? "/api/whatsapp/send"
        : channelType === "instagram_message"
          ? "/api/instagram/send"
          : channelType === "facebook_message"
            ? "/api/facebook/send"
            : null

    if (!apiEndpoint) return

    setSending(true)
    try {
      const response = await fetch(apiEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contactId: contact.id,
          message: outgoing,
          mediaUrl: attachment?.url,
          mediaKind: attachment?.kind,
          mediaMime: attachment?.mime,
          filename: attachment?.filename,
        }),
      })

      const result = await response.json()

      if (result.success) {
        const newInteraction: Interaction = {
          id: `temp-${Date.now()}`,
          contact_id: contact.id,
          lead_id: null,
          deal_id: null,
          type: channelType,
          direction: "outbound",
          subject: null,
          // As the send routes store it (trimmed): a signature saved with a
          // line break at the end must not keep the bubble from matching.
          body: outgoing.trim(),
          media_url: attachment?.url ?? null,
          media_type: attachment?.kind ?? null,
          media_mime: attachment?.mime ?? null,
          channel_message_id: null,
          channel_metadata: null,
          team_member_id: null,
          occurred_at: new Date().toISOString(),
          created_at: new Date().toISOString(),
        }
        onMessageSent(newInteraction, sentAt)
        clearSent()
      } else {
        failed(result.error || "Error al enviar")
      }
    } catch {
      // A 504 page in HTML also lands here (response.json() throws).
      failed("Error de conexion", true)
    } finally {
      if (stillOpen()) refocusRef.current = true
      setSending(false)
    }
  }, [
    toast,
    text,
    attachment,
    sending,
    uploading,
    channelType,
    contact.id,
    contact.first_name,
    contact.last_name,
    onMessageSent,
    signature,
    isNote,
    mentionedIds,
  ])

  // -------------------------------------------------------------------------
  // Textarea change handler — manages mention picker + canned-responses "/"
  // -------------------------------------------------------------------------

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value
    const cursor = e.target.selectionStart ?? value.length
    setText(value)

    if (isNote) {
      const token = detectMentionToken(value, cursor)
      if (token) {
        mentionStartRef.current = token.start
        setMentionQuery(token.query)
        setMentionOpen(true)
      } else if (mentionOpen) {
        setMentionOpen(false)
      }
      return
    }

    // Message mode: canned responses with "/"
    if (value.startsWith("/") && !pickerOpen) {
      setPickerFilter(value.slice(1))
      setPickerOpen(true)
    } else if (pickerOpen && value.startsWith("/")) {
      setPickerFilter(value.slice(1))
    } else if (pickerOpen && !value.startsWith("/")) {
      setPickerOpen(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Pickers handle their own arrow/enter keys
    if (pickerOpen || mentionOpen) return
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  const handlePickTemplate = (item: CannedResponse) => {
    setText(item.body)
    setPickerOpen(false)
    setTimeout(() => {
      const el = textareaRef.current
      if (el) {
        el.focus()
        el.setSelectionRange(item.body.length, item.body.length)
      }
    }, 0)
  }

  const openMentionMenuManually = () => {
    if (!isNote) return
    const el = textareaRef.current
    if (!el) return
    const cursor = el.selectionStart ?? text.length
    const before = text.slice(0, cursor)
    const needsSpace = before.length > 0 && !/\s$/.test(before)
    const insertion = (needsSpace ? " @" : "@")
    const newText = before + insertion + text.slice(cursor)
    setText(newText)
    mentionStartRef.current = before.length + (needsSpace ? 1 : 0)
    setMentionQuery("")
    setMentionOpen(true)
    setTimeout(() => {
      const pos = before.length + insertion.length
      el.focus()
      el.setSelectionRange(pos, pos)
    }, 0)
  }

  if (!channel.canSend && !isNote) {
    return (
      <div className="border-t border-gray-200 px-4 py-3 flex-shrink-0">
        <ModeTabs mode={mode} onChange={setMode} />
        <div className="flex items-center gap-2 text-sm text-gray-400 mt-2">
          <AlertCircle className="w-4 h-4" />
          <span>
            El envio de mensajes por {channel.label} estara disponible
            proximamente.
          </span>
        </div>
      </div>
    )
  }

  return (
    <div
      className={cn(
        "border-t px-4 py-3 flex-shrink-0 relative transition-colors",
        isNote ? "border-amber-200 bg-amber-50/40" : "border-gray-200"
      )}
    >
      <ModeTabs mode={mode} onChange={setMode} />

      {/* Canned responses popover */}
      {!isNote && (
        <CannedResponsesPicker
          open={pickerOpen}
          initialFilter={pickerFilter}
          onClose={() => setPickerOpen(false)}
          onPick={handlePickTemplate}
        />
      )}

      {/* Product picker popover */}
      {!isNote && (
        <ProductPickerPopover
          open={productPickerOpen}
          onClose={() => setProductPickerOpen(false)}
          onPick={handlePickProduct}
        />
      )}

      {/* Emoji picker popover */}
      <EmojiPicker
        open={emojiOpen}
        onClose={() => setEmojiOpen(false)}
        onPick={(e) => insertEmoji(e)}
      />

      {/* Mention picker popover (note mode only) */}
      {isNote && (
        <MentionPicker
          open={mentionOpen}
          query={mentionQuery}
          members={teamMembers}
          onClose={() => setMentionOpen(false)}
          onPick={handlePickMention}
        />
      )}

      {/* Error display */}
      {error && (
        <div className="mb-2 text-xs text-red-600 flex items-center gap-1">
          <AlertCircle className="w-3 h-3" />
          {error}
        </div>
      )}

      {/* Attachment preview (message mode only) */}
      {!isNote && (attachment || uploading) && (
        <div className="mb-2 flex items-center gap-2 bg-gray-50 border border-gray-200 rounded-lg p-2 max-w-xs">
          {uploading ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin text-gray-400" />
              <span className="text-xs text-gray-500">Subiendo archivo...</span>
            </>
          ) : attachment ? (
            <>
              {attachment.kind === "image" ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={attachment.url}
                  alt={attachment.filename}
                  className="w-10 h-10 rounded object-cover flex-shrink-0"
                />
              ) : attachment.kind === "audio" ? (
                <audio
                  src={attachment.url}
                  controls
                  preload="metadata"
                  className="h-9 flex-1 min-w-0"
                />
              ) : (
                <div className="w-10 h-10 rounded bg-gray-200 flex items-center justify-center flex-shrink-0">
                  <FileText className="w-5 h-5 text-gray-500" />
                </div>
              )}
              {attachment.kind !== "audio" && (
                <span className="text-xs text-gray-700 truncate flex-1">
                  {attachment.filename}
                </span>
              )}
              <button
                type="button"
                onClick={() => setAttachment(null)}
                className="flex-shrink-0 text-gray-400 hover:text-red-500"
                title="Quitar archivo"
              >
                <X className="w-4 h-4" />
              </button>
            </>
          ) : null}
        </div>
      )}

      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        accept="image/*,video/*,audio/*,application/pdf"
        onChange={handleFileChange}
      />

      <div className="flex items-end gap-2">
        {/* Channel / mode indicator */}
        <div className="flex-shrink-0 pb-1.5">
          {isNote ? (
            <StickyNote className="w-5 h-5 text-amber-500" />
          ) : (
            <ChannelIcon className={cn("w-5 h-5", channel.color)} />
          )}
        </div>

        {/* Action buttons */}
        {isNote ? (
          <button
            type="button"
            onClick={openMentionMenuManually}
            disabled={sending}
            title="Mencionar a alguien del equipo"
            className={cn(
              "flex-shrink-0 w-9 h-9 rounded-lg flex items-center justify-center transition-colors border bg-white border-amber-200 text-amber-700 hover:bg-amber-100",
              sending && "opacity-50 cursor-not-allowed"
            )}
          >
            <AtSign className="w-4 h-4" />
          </button>
        ) : (
          <>
            {/* Not while recording either: the voice note would replace the
                file, or go out after it, and "uploading" would end with the
                first of the two. */}
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading || sending || recording || micOpening}
              title="Adjuntar archivo o foto"
              className={cn(
                "flex-shrink-0 w-9 h-9 rounded-lg flex items-center justify-center transition-colors border",
                "bg-white border-gray-200 text-gray-500 hover:bg-gray-50 hover:text-veloce-600",
                (uploading || sending || recording || micOpening) && "opacity-50 cursor-not-allowed"
              )}
            >
              <Paperclip className="w-4 h-4" />
            </button>

            {recording ? (
              <div className="flex-shrink-0 h-9 flex items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-1.5">
                <button
                  type="button"
                  onClick={() => finishRecording(true)}
                  title="Descartar grabación"
                  className="w-7 h-7 rounded-md flex items-center justify-center text-gray-500 hover:bg-white hover:text-red-600"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
                <span className="flex items-center gap-1.5 text-xs font-medium text-red-700 tabular-nums">
                  <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
                  {formatDuration(recordSeconds)}
                </span>
                <button
                  type="button"
                  onClick={() => finishRecording(false)}
                  title="Terminar grabación"
                  className="w-7 h-7 rounded-md flex items-center justify-center bg-red-500 text-white hover:bg-red-600"
                >
                  <Square className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={startRecording}
                disabled={uploading || sending || !!attachment || micOpening}
                title="Grabar nota de voz"
                className={cn(
                  "flex-shrink-0 w-9 h-9 rounded-lg flex items-center justify-center transition-colors border",
                  "bg-white border-gray-200 text-gray-500 hover:bg-gray-50 hover:text-veloce-600",
                  (uploading || sending || !!attachment || micOpening) && "opacity-50 cursor-not-allowed"
                )}
              >
                <Mic className="w-4 h-4" />
              </button>
            )}

            {/* The product's photo is an attachment: not while another one
                is on its way (it would replace the product's photo). */}
            <button
              type="button"
              onClick={() => setProductPickerOpen((v) => !v)}
              disabled={sending || uploading || recording || micOpening}
              title="Enviar producto del catálogo"
              className={cn(
                "flex-shrink-0 w-9 h-9 rounded-lg flex items-center justify-center transition-colors border",
                productPickerOpen
                  ? "bg-veloce-50 border-veloce-300 text-veloce-700"
                  : "bg-white border-gray-200 text-gray-500 hover:bg-gray-50 hover:text-veloce-600",
                (sending || uploading || recording || micOpening) && "opacity-50 cursor-not-allowed"
              )}
            >
              <Package className="w-4 h-4" />
            </button>
          </>
        )}

        <button
          type="button"
          onClick={() => setEmojiOpen((v) => !v)}
          disabled={sending}
          title="Emojis"
          className={cn(
            "flex-shrink-0 w-9 h-9 rounded-lg flex items-center justify-center transition-colors border",
            emojiOpen
              ? "bg-veloce-50 border-veloce-300 text-veloce-700"
              : "bg-white border-gray-200 text-gray-500 hover:bg-gray-50 hover:text-veloce-600",
            sending && "opacity-50 cursor-not-allowed"
          )}
        >
          <Smile className="w-4 h-4" />
        </button>

        {!isNote && (
          <button
            type="button"
            onClick={() => {
              setPickerFilter("")
              setPickerOpen((v) => !v)
            }}
            disabled={sending}
            title="Plantillas (o escribe / al inicio)"
            className={cn(
              "flex-shrink-0 w-9 h-9 rounded-lg flex items-center justify-center transition-colors border",
              pickerOpen
                ? "bg-veloce-50 border-veloce-300 text-veloce-700"
                : "bg-white border-gray-200 text-gray-500 hover:bg-gray-50 hover:text-veloce-600",
              sending && "opacity-50 cursor-not-allowed"
            )}
          >
            <Sparkles className="w-4 h-4" />
          </button>
        )}

        {/* Text input */}
        <textarea
          ref={textareaRef}
          value={text}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          placeholder={
            isNote
              ? "Escribe una nota interna... @ para mencionar a alguien"
              : "Escribe un mensaje... (o '/' para usar plantillas)"
          }
          rows={1}
          className={cn(
            "flex-1 min-h-[36px] max-h-[120px] rounded-lg border px-3 py-2 text-sm placeholder:text-gray-400 focus:outline-none focus:ring-1 resize-none",
            isNote
              ? "border-amber-300 bg-amber-50 text-amber-900 focus:border-amber-500 focus:ring-amber-500"
              : "border-gray-300 text-gray-900 focus:border-veloce-500 focus:ring-veloce-500"
          )}
          disabled={sending}
        />

        {/* Send / Save button */}
        <button
          onClick={handleSend}
          disabled={(!text.trim() && (isNote || !attachment)) || sending || (uploading && !isNote)}
          className={cn(
            "flex-shrink-0 h-9 rounded-lg flex items-center justify-center transition-colors px-3 gap-1.5 text-sm font-medium",
            isNote
              ? text.trim() && !sending
                ? "bg-amber-500 text-white hover:bg-amber-600"
                : "bg-amber-100 text-amber-300 cursor-not-allowed"
              : (text.trim() || attachment) && !sending && !uploading
                ? "bg-veloce-500 text-white hover:bg-veloce-600"
                : "bg-gray-100 text-gray-400 cursor-not-allowed"
          )}
          title={isNote ? "Guardar nota (Enter)" : "Enviar (Enter)"}
        >
          {sending ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : isNote ? (
            <>
              <StickyNote className="w-4 h-4" />
              <span>Guardar</span>
            </>
          ) : (
            <Send className="w-4 h-4" />
          )}
        </button>
      </div>

      <p className="text-[10px] text-gray-400 mt-1">
        {isNote
          ? "Las notas solo las ve el equipo — el cliente NO las recibe. Usa @ para mencionar."
          : "Enter para enviar, Shift+Enter para nueva linea, / para plantillas"}
      </p>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tabs above the composer
// ---------------------------------------------------------------------------

function ModeTabs({
  mode,
  onChange,
}: {
  mode: Mode
  onChange: (m: Mode) => void
}) {
  return (
    <div className="flex gap-1 mb-2 -mt-1">
      <button
        type="button"
        onClick={() => onChange("message")}
        className={cn(
          "px-2.5 py-1 rounded-md text-xs font-medium transition-colors flex items-center gap-1.5 border",
          mode === "message"
            ? "bg-white text-gray-900 border-gray-300 shadow-sm"
            : "text-gray-500 border-transparent hover:text-gray-700"
        )}
      >
        <MessageCircle className="w-3.5 h-3.5" />
        Mensaje
      </button>
      <button
        type="button"
        onClick={() => onChange("note")}
        className={cn(
          "px-2.5 py-1 rounded-md text-xs font-medium transition-colors flex items-center gap-1.5 border",
          mode === "note"
            ? "bg-amber-100 text-amber-800 border-amber-300 shadow-sm"
            : "text-gray-500 border-transparent hover:text-gray-700"
        )}
      >
        <StickyNote className="w-3.5 h-3.5" />
        Nota interna
      </button>
    </div>
  )
}
