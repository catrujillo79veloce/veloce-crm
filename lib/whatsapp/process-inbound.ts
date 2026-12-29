// ---------------------------------------------------------------------------
// WhatsApp inbound pipeline: CRM + AI agent + reply.
//
// Shared by every WhatsApp transport. Meta's Cloud API webhook
// (/api/webhooks/whatsapp) and Telnyx's (/api/webhooks/telnyx) both parse
// their own payload into ParsedWhatsAppMessage and hand it here, so the bot
// behaves the same whichever way a message arrives.
// ---------------------------------------------------------------------------

import { createAdminClient } from "@/lib/supabase/admin"
import {
  sendWhatsAppMessage,
  sendWhatsAppMedia,
  type ParsedWhatsAppMessage,
  type SendResult,
  type WhatsAppProvider,
} from "@/lib/integrations/whatsapp"
import { telnyxSendMetadata } from "@/lib/whatsapp/delivery-status"
import {
  extractPhotoRequest,
  findProductPhoto,
  type ProductPhoto,
} from "@/lib/ai/product-photo"
import { applyBookingRequest } from "@/lib/ai/agenda"
import {
  extractAdvisorRequest,
  sendAdvisorAlert,
  handleAdminReply,
  isAdminPhone,
} from "@/lib/ai/escalation"
import { formatReplyForChannel } from "@/lib/ai/format-reply"
import { isWhatsAppUserId, normalizePhone } from "@/lib/utils"
import { historyWithAppGreeting } from "@/lib/whatsapp/app-greeting"
import { hiddenNumberName } from "@/lib/whatsapp/contact-address"
import { describeDbError } from "@/lib/contacts/identity"
import {
  findOrCreateWhatsAppContact,
  refindWhatsAppContact,
  saveInboundInteraction,
  saveSentReply,
} from "@/lib/contacts/ingest"
import { sendLostMessageAlert, type LostMessage } from "@/lib/contacts/loss-alert"
import { generateAgentResponse } from "@/lib/ai/veloce-agent"
import { askNote, getCityContext, saveCustomerCity, settleCity } from "@/lib/ai/customer-city"
import { detectHotMessage, sendHotAlert } from "@/lib/ai/hot-detector"
import { notifyAdminOfNewMessage, alertAdminSystemFailure } from "@/lib/ai/notify-admin"
import {
  downloadAndStore,
  getWhatsAppMediaUrl,
} from "@/lib/integrations/media-storage"
import { transcribeAudio } from "@/lib/ai/transcribe"
import { captionImage } from "@/lib/ai/vision"
import {
  buildAdContext,
  buildAIInput,
  describeInbound,
  HISTORY_COLUMNS,
  toConversationHistory,
  type HistoryRow,
} from "@/lib/ai/build-ai-input"
import { classifyIntent } from "@/lib/ai/classify-intent"
import {
  customerCopies,
  replyStillWanted,
  shouldAIReplyToAll,
  transcribeOutboundAudios,
} from "@/lib/ai/reply-guards"
import { applyIntentTag } from "@/lib/ai/apply-intent-tag"
import { isOwnPhone } from "@/lib/ai/operators"
import { sendFailureAlert } from "@/lib/integrations/send-failures"
import { crmContactUrl } from "@/lib/ai/notify-admin"

// Allow up to 60s for AI response generation + WhatsApp send

const ADMIN_PHONE = process.env.ADMIN_ALERT_PHONE ?? "573176354893"

export async function processWhatsAppMessages(
  messages: ParsedWhatsAppMessage[]
): Promise<void> {
  if (messages.length === 0) return

  const supabase = createAdminClient()

  // Alerts and tagging run concurrently with the AI reply, but every promise
  // is collected and awaited before this function returns. Vercel freezes the
  // instance the moment the webhook responds, so a truly fire-and-forget
  // notification can be killed mid-flight — which is how new messages ended up
  // reaching nobody.
  const background: Promise<unknown>[] = []

  for (const msg of messages) {
    try {
      const normalizedPhone = normalizePhone(msg.phone)

      // --- One of our own numbers (e.g. a CRM alert reaching the shop) ---
      // Never a customer: don't save it as one and never answer it, or our
      // numbers would end up talking to each other.
      if (await isOwnPhone(normalizedPhone)) {
        console.log("[WhatsApp] Ignored message from our own number")
        continue
      }

      // --- Deduplication ---
      const { data: existing } = await supabase
        .from("crm_interactions")
        .select("id")
        .eq("channel_message_id", msg.messageId)
        .limit(1)

      if (existing && existing.length > 0) continue

      // --- Operator replying to one of our alerts ---
      // The operator swipes on an alert in WhatsApp and types: that answer
      // goes to the customer the alert was about, not into the bot.
      if (msg.quotedMessageId && (await isAdminPhone(normalizedPhone))) {
        const handled = await handleAdminReply({
          supabase,
          messageId: msg.messageId,
          quotedMessageId: msg.quotedMessageId,
          text: msg.message || msg.caption || "",
          hasMedia: !!msg.media,
          operatorPhone: normalizedPhone,
        })
        if (handled) continue
      }

      // --- Find or create the contact ---
      // A new customer's first messages often arrive together, each in its
      // own run: the run that loses the race to create the contact uses the
      // one the other run created (see lib/contacts/ingest). The ad that
      // brought the customer is recorded either way.
      // The webhook answers 200 whatever happens, so nobody retries: a
      // message that cannot be saved has nowhere to go and a person must
      // answer that customer. The alert says who, what and where.
      const reportLoss = (stage: LostMessage["stage"], error: LostMessage["error"]) =>
        background.push(
          sendLostMessageAlert({
            channel: "whatsapp",
            stage,
            customerId: normalizedPhone,
            customerName: msg.senderName,
            text: msg.message || msg.caption,
            mediaKind: msg.media?.kind,
            provider: msg.provider,
            error,
          })
        )

      const resolved = await findOrCreateWhatsAppContact(supabase, {
        address: normalizedPhone,
        senderName: msg.senderName,
        referral: msg.referral,
      })
      if (!resolved.ok) {
        console.error(
          "[WhatsApp] MESSAGE LOST — contact could not be saved:",
          describeDbError(resolved.error)
        )
        reportLoss("contact", resolved.error)
        continue
      }
      // The contact found or created. The message may still end up on
      // another one (see the save below): after saving, `contactId` is that.
      const foundContactId = resolved.id
      if (!resolved.existing) console.log("[WhatsApp] New contact:", foundContactId)

      // --- Save inbound message (with media if present) ---
      const occurredAt = msg.timestamp
        ? new Date(parseInt(msg.timestamp) * 1000).toISOString()
        : new Date().toISOString()

      // --- Media: download from Meta, store in Supabase, optional AI processing ---
      let mediaUrl: string | null = null
      let mediaMime: string | null = null
      let mediaType: string | null = null
      let transcription: string | null = null
      let visionCaption: string | null = null

      if (msg.media) {
        try {
          // Meta gives a media id to resolve; other transports (Telnyx) hand
          // over a download URL directly.
          const meta = msg.media.url
            ? { url: msg.media.url, mime: msg.media.mime }
            : await getWhatsAppMediaUrl(msg.media.id)
          if (meta?.url) {
            const stored = await downloadAndStore({
              supabase,
              metaUrl: meta.url,
              bearerToken: msg.media.url
                ? msg.media.bearerToken
                : process.env.WHATSAPP_ACCESS_TOKEN,
              contactId: foundContactId,
              kind: msg.media.kind,
              mime: meta.mime ?? msg.media.mime,
              filename: msg.media.filename,
            })
            mediaUrl = stored.url
            mediaMime = meta.mime ?? msg.media.mime
            mediaType = msg.media.kind

            // Audio → Whisper
            if (msg.media.kind === "audio") {
              transcription = await transcribeAudio({
                audioUrl: stored.url,
                mime: mediaMime,
              })
            }
            // Image → Claude vision
            if (msg.media.kind === "image" || msg.media.kind === "sticker") {
              visionCaption = await captionImage({
                imageUrl: stored.url,
                mime: mediaMime,
              })
            }
          }
        } catch (e) {
          console.error("[WhatsApp] Media processing failed:", e)
        }
      }

      // A merge of duplicate contacts can delete this contact while the
      // message is in flight (23503): it is then saved on the contact that
      // took over this number.
      const saved = await saveInboundInteraction(
        supabase,
        {
          contact_id: foundContactId,
          type: "whatsapp_message",
          direction: "inbound",
          body: msg.message || msg.caption || "",
          channel_message_id: msg.messageId,
          channel_metadata: {
            phone: msg.phone,
            sender_name: msg.senderName ?? null,
            ...(msg.referral ? { referral: msg.referral } : {}),
            ...(msg.provider ? { provider: msg.provider } : {}),
          },
          media_url: mediaUrl,
          media_type: mediaType,
          media_mime: mediaMime,
          media_caption: msg.caption ?? null,
          transcription,
          vision_caption: visionCaption,
          occurred_at: occurredAt,
        },
        {
          label: "WhatsApp",
          refindContact: () => refindWhatsAppContact(supabase, normalizedPhone),
        }
      )
      // "duplicate" = unique violation on channel_message_id: a concurrent
      // Meta retry already owns this message, so skipping is correct.
      //
      // "lost" is a real write failure and the customer's message is gone.
      // Treating every error as "duplicate" made those losses invisible — the
      // log even claimed the opposite of what happened.
      if (saved.status === "duplicate") {
        console.log("[WhatsApp] Duplicate webhook suppressed:", msg.messageId)
        continue
      }
      if (saved.status === "lost") {
        console.error("[WhatsApp] MESSAGE LOST — insert failed:", describeDbError(saved.error))
        reportLoss("message", saved.error)
        continue
      }
      // The contact the message was saved on: the one found above, or the
      // one that took over its number if a merge deleted it meanwhile.
      // Everything below (alerts, tags, the bot's checks) works on this one.
      const contactId = saved.contactId

      console.log("[WhatsApp] Inbound saved for:", contactId)

      // --- HOT ALERT: notify admin if message shows buying intent ---
      // Built from the transcription / vision caption too, not just the raw
      // text field: for a voice note or a photo that field is empty, which made
      // every media alert arrive blank and kept the buying-intent detector from
      // ever firing on the way most customers actually write.
      const alertText = describeInbound({
        text: msg.message,
        caption: msg.caption,
        transcription,
        visionCaption,
        mediaType,
      })
      const detection = detectHotMessage(alertText)
      const contactName =
        msg.senderName ??
        (isWhatsAppUserId(normalizedPhone)
          ? Object.values(hiddenNumberName(normalizedPhone)).join(" ")
          : normalizedPhone)
      // Surface the originating ad in admin notifications
      const messageForAlerts = msg.referral
        ? `${alertText}\n📣 Viene de la pauta: ${msg.referral.headline ?? "Click-to-WhatsApp"}`
        : alertText
      const isAdminSelf = await isAdminPhone(normalizedPhone)
      const hotPingFired = detection.isHot && !isAdminSelf

      if (!isAdminSelf) {
        if (hotPingFired) {
          background.push(
            sendHotAlert({
              adminPhone: ADMIN_PHONE,
              contactName,
              contactId,
              channel: "whatsapp",
              customerPhone: normalizedPhone,
              message: messageForAlerts,
              detection,
            }).catch((e) => console.error("[WhatsApp] Hot alert failed:", e))
          )
        }
        background.push(
          notifyAdminOfNewMessage({
            supabase,
            contactId,
            contactName,
            channel: "whatsapp",
            customerPhone: normalizedPhone,
            message: messageForAlerts,
            skip: hotPingFired, // hot alert already pushed for this message
          }).catch((e) => console.error("[WhatsApp] Notify admin failed:", e))
        )
      }

      // --- AUTO-TAG by intent (fire-and-forget, doesn't block the bot) ---
      const intentInput = transcription
        ? `${msg.message} ${transcription}`.trim()
        : msg.message
      if (intentInput && intentInput.length > 2) {
        background.push(
          classifyIntent(intentInput)
            .then((res) => {
              if (res) return applyIntentTag(supabase, contactId, res.intent, res.confidence)
            })
            .catch((e) => console.error("[WhatsApp] Intent tag failed:", e))
        )
      }

      // --- AI REPLY GATE: respect per-contact pause + global pause ---
      // On every copy of this customer: the bot switched off (or paused) on
      // the copy the team has open must not answer on the other one.
      const gate = await shouldAIReplyToAll(
        supabase,
        await customerCopies(supabase, contactId, normalizedPhone)
      )
      if (!gate.ok) {
        console.log(
          `[WhatsApp] AI skipped for ${contactId} — reason=${gate.reason}`
        )
        continue
      }

      // --- Get conversation history for context ---
      // Voice notes the team sent from the inbox: let the bot read them.
      // On every copy: the bot reads the history of all of them.
      await transcribeOutboundAudios(
        supabase,
        await customerCopies(supabase, contactId, normalizedPhone),
        "whatsapp_message"
      )

      // Every copy of the customer: a first message saved on a parallel copy
      // belongs to this conversation (looked up again on each read, since
      // that copy may appear while waiting for the app's greeting).
      const readHistory = async (): Promise<HistoryRow[]> => {
        const copies = await customerCopies(supabase, contactId, normalizedPhone)
        const { data } = await supabase
          .from("crm_interactions")
          .select(HISTORY_COLUMNS)
          .in("contact_id", copies)
          .eq("type", "whatsapp_message")
          .order("occurred_at", { ascending: false })
          .limit(10)
        return (data ?? []) as HistoryRow[]
      }
      let history = await readHistory()
      // On the shop number the WhatsApp Business app greets a new customer by
      // itself, a few seconds after their first message: let the bot see that
      // greeting before answering, so it does not greet them all over again.
      if (msg.provider === "telnyx") {
        history = await historyWithAppGreeting(supabase, {
          rows: history,
          current: { messageId: msg.messageId, occurredAt },
          readHistory,
        })
      }

      // Fetch the most RECENT 10, then restore chronological order. (Ascending
      // + limit returned the oldest 10, so the bot never saw recent turns.)
      const conversationHistory = toConversationHistory(history, msg.messageId)

      // --- Generate AI response ---
      // When the message is media-only, give the bot context from
      // transcription (audio) or vision caption (image) so it can respond.
      const promptForAI = buildAIInput({
        text: msg.message,
        caption: msg.caption,
        transcription,
        visionCaption,
        mediaType,
      })
      if (!promptForAI) {
        // Nothing the bot can respond to — skip silently
        continue
      }
      // If the user came from an ad, tell the bot which one so a bare
      // "info" / "precio?" can be answered in context.
      const adContext = buildAdContext(msg.referral)
      const cityContext = await getCityContext(supabase, contactId, conversationHistory)
      const aiReply = await generateAgentResponse(
        adContext + promptForAI,
        conversationHistory,
        { cityBlock: cityContext.block, note: askNote(cityContext) }
      )
      // The customer said where they are: the bot marks it with [CIUDAD: ...].
      // Saved even if this reply ends up not being sent; the fact stands.
      const { text: aiResponse, city } = settleCity(
        aiReply ?? "",
        cityContext,
        promptForAI
      )
      if (city) background.push(saveCustomerCity(supabase, contactId, city))

      // AI call failed (retired model / bad key / outage). Alert the operator
      // instead of silently sending a canned reply, and let a human take over.
      if (!aiReply) {
        await alertAdminSystemFailure(
          "Bot de IA caído",
          `La IA no pudo responder un WhatsApp (contacto ${contactId}). Revisa el modelo/credenciales de Anthropic — atiende manualmente mientras tanto.`
        )
        continue
      }

      // Before anything goes out (alerts, booking, the reply itself): if the
      // customer wrote again, the run for the newer message answers; if a
      // person answered from the shop phone or the inbox meanwhile, or the bot
      // was switched off, nothing is sent on top of them.
      const lastLook = await replyStillWanted(
        supabase,
        contactId,
        "whatsapp_message",
        msg.messageId,
        { phone: normalizedPhone }
      )
      if (!lastLook.ok) {
        console.log(
          `[WhatsApp] Reply dropped for ${contactId} — reason=${lastLook.reason}`
        )
        continue
      }

      // The bot requests a catalog photo with a [FOTO: ...] marker. Strip it
      // out and resolve the real image; the customer gets the text first and
      // the photo right after, like a human asesor would send it.
      // ...then make it look like a WhatsApp message: the model still writes
      // **negrita** and bullet lists, which WhatsApp shows literally.
      // The bot flags what it cannot settle itself with [ASESOR: ...]. Strip
      // the marker and ping the operator, who can answer by replying to that
      // ping in WhatsApp.
      const advisor = extractAdvisorRequest(aiResponse)
      if (advisor.reason && !isAdminSelf) {
        background.push(
          sendAdvisorAlert({
            supabase,
            contactId,
            contactName,
            channel: "whatsapp",
            customerPhone: normalizedPhone,
            reason: advisor.reason,
            customerMessage: alertText,
          }).catch((e) => console.error("[WhatsApp] Advisor alert failed:", e))
        )
      }
      // A chosen slot comes as [CITA: ...]: save it in the agenda before
      // answering, so the customer is never confirmed a slot that was taken.
      const booking = await applyBookingRequest({
        supabase,
        reply: advisor.text,
        contactId,
        contactName,
        channel: "whatsapp",
      })
      const { text: rawReply, productName } = extractPhotoRequest(booking.text)
      const replyText = formatReplyForChannel(rawReply, "whatsapp")
      const photo = productName ? await findProductPhoto(productName) : null
      if (productName && !photo) {
        console.warn("[WhatsApp] Bot pidió una foto inexistente:", productName)
      }
      const messageText =
        replyText || (photo ? `Te comparto la foto de la ${photo.name} 👇` : "")

      if (!messageText) {
        console.error("[WhatsApp] Empty AI reply, skipping:", contactId)
        continue
      }

      // --- Send reply via WhatsApp API ---
      // Answer on the transport the customer wrote on: a number can only
      // reply inside its own conversation.
      await sendBotReply(supabase, {
        contactId,
        contactName,
        phone: normalizedPhone,
        text: messageText,
        photo,
        answering: msg.messageId,
        provider: msg.provider ?? "meta",
      })
    } catch (error) {
      console.error("[WhatsApp] Error:", error)
    }
  }

  // Let alerts and tagging finish before the runtime freezes this instance.
  await Promise.allSettled(background)
}

/** How sendBotReply sends and alerts; tests pass their own. */
export interface BotReplyDeps {
  sendText: typeof sendWhatsAppMessage
  sendMedia: typeof sendWhatsAppMedia
  alert: typeof alertAdminSystemFailure
}

/**
 * Send the bot's reply to a WhatsApp customer, the text and then the product
 * photo, and save it in the CRM with what a later "not delivered" report
 * needs: Telnyx's id of each send (the photo's apart) and the customer's
 * message it answers. Exported for tests.
 */
export async function sendBotReply(
  supabase: ReturnType<typeof createAdminClient>,
  reply: {
    contactId: string
    contactName: string
    /** normalizePhone'd address (phone or WhatsApp user id). */
    phone: string
    text: string
    photo: ProductPhoto | null
    /** The customer's message this answers (WhatsApp's id). */
    answering: string
    /** The transport the customer wrote on. */
    provider: WhatsAppProvider
  },
  deps: Partial<BotReplyDeps> = {}
): Promise<SendResult> {
  const d: BotReplyDeps = {
    sendText: sendWhatsAppMessage,
    sendMedia: sendWhatsAppMedia,
    alert: alertAdminSystemFailure,
    ...deps,
  }
  const { contactId, contactName, phone, photo } = reply
  const via = { provider: reply.provider }
  const sent = await d.sendText(phone, reply.text, via)

  if (!sent.ok) {
    console.error("[WhatsApp] Failed to send reply to:", phone, sent.error)
    // A broken channel (expired Meta token, bad Telnyx key, no balance…)
    // must reach a person — otherwise every reply fails in silence.
    const failure = sendFailureAlert(sent.errorCode, via.provider)
    if (failure) {
      await d.alert(
        failure.kind,
        `No se pudo enviar la respuesta del bot a ${contactName} (${crmContactUrl(contactId)}): ${sent.error}. ${failure.hint}`,
        failure.perCustomer ? { subject: contactId } : {}
      )
    }
    return sent
  }

  // A failed photo is not a failed reply: the text already went out.
  let photoUrl: string | null = null
  let photoSent: SendResult | null = null
  if (photo) {
    photoSent = await d.sendMedia(phone, "image", photo.imageUrl, undefined, undefined, via)
    if (photoSent.ok) {
      photoUrl = photo.imageUrl
    } else {
      console.error("[WhatsApp] Product photo failed:", photoSent.error)
    }
  }

  // Save outbound message in CRM. If a merge deleted the contact while
  // the AI was thinking, it goes to the contact that took over. Saved after
  // the photo (up to 15 s): Telnyx's report that the text did not arrive can
  // come before, and delivery-failure.ts keeps looking for this row for 18 s
  // (LOOKUP_WAITS_MS).
  await saveSentReply(
    supabase,
    {
      contact_id: contactId,
      type: "whatsapp_message",
      direction: "outbound",
      body: reply.text,
      media_url: photoUrl,
      media_type: photoUrl ? "image" : null,
      channel_metadata: {
        ai_generated: true,
        // The customer's message this answers. If WhatsApp does not
        // deliver the reply, it is resent only while this is still
        // their newest message (lib/whatsapp/delivery-failure.ts).
        answering: reply.answering,
        ...(photoUrl ? { product_photo: photo?.name } : {}),
        // Telnyx's ids, to find this row when Telnyx reports later
        // that the text or the photo never arrived.
        ...telnyxSendMetadata(via.provider, sent, photoSent),
      },
      occurred_at: new Date().toISOString(),
    },
    {
      label: "WhatsApp",
      answering: reply.answering,
      refindContact: () => refindWhatsAppContact(supabase, phone),
    }
  )
  console.log("[WhatsApp] AI replied to:", contactId)
  return sent
}
