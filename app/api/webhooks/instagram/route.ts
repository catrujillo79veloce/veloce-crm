import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { verifyWebhookSignatureAny } from "@/lib/integrations/webhook-verify"
import {
  parseInstagramWebhook,
  sendInstagramMessage,
  sendInstagramMedia,
} from "@/lib/integrations/instagram"
import { extractPhotoRequest, findProductPhoto } from "@/lib/ai/product-photo"
import { applyBookingRequest } from "@/lib/ai/agenda"
import { extractAdvisorRequest, sendAdvisorAlert } from "@/lib/ai/escalation"
import { formatReplyForChannel } from "@/lib/ai/format-reply"
import { generateAgentResponse } from "@/lib/ai/veloce-agent"
import { askNote, getCityContext, saveCustomerCity, settleCity } from "@/lib/ai/customer-city"
import { detectHotMessage, sendHotAlert } from "@/lib/ai/hot-detector"
import { notifyAdminOfNewMessage, alertAdminSystemFailure } from "@/lib/ai/notify-admin"
import { shouldAIReply } from "@/lib/ai/should-reply"
import { downloadAndStore } from "@/lib/integrations/media-storage"
import { transcribeAudio } from "@/lib/ai/transcribe"
import { captionImage } from "@/lib/ai/vision"
import {
  buildAdContext,
  buildAIInput,
  describeInbound,
  HISTORY_COLUMNS,
  toConversationHistory,
} from "@/lib/ai/build-ai-input"
import { classifyIntent } from "@/lib/ai/classify-intent"
import { isLatestInbound, transcribeOutboundAudios } from "@/lib/ai/reply-guards"
import { applyIntentTag } from "@/lib/ai/apply-intent-tag"
import { describeDbError } from "@/lib/contacts/identity"
import {
  findContactBySocialId,
  findOrCreateContact,
  saveInboundInteraction,
  saveSentReply,
} from "@/lib/contacts/ingest"
import { sendLostMessageAlert, type LostMessage } from "@/lib/contacts/loss-alert"

// Allow up to 60s for AI response generation + Instagram send
export const maxDuration = 60

const ADMIN_PHONE = process.env.ADMIN_ALERT_PHONE ?? "573176354893"

// ---------------------------------------------------------------------------
// GET - Webhook verification
// ---------------------------------------------------------------------------

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams

  const mode = searchParams.get("hub.mode")
  const token = searchParams.get("hub.verify_token")
  const challenge = searchParams.get("hub.challenge")

  if (mode === "subscribe" && token === process.env.INSTAGRAM_VERIFY_TOKEN) {
    console.log("[Instagram Webhook] Verification successful")
    return new NextResponse(challenge, { status: 200 })
  }

  console.warn("[Instagram Webhook] Verification failed")
  return NextResponse.json({ error: "Forbidden" }, { status: 403 })
}

// ---------------------------------------------------------------------------
// POST - Receive Instagram messaging events
// ---------------------------------------------------------------------------

export async function POST(request: NextRequest) {
  const rawBody = await request.text()

  // Signature verification — STRICT (fail closed).
  //
  // Instagram messaging uses Instagram Login (IGAA tokens, graph.instagram.com)
  // and Meta signs those webhooks with the dedicated Instagram-app secret, which
  // is NOT the shared Meta/Facebook app secret — enforcing against the wrong one
  // previously 401'd all real IG traffic. The real secret now lives in
  // INSTAGRAM_APP_SECRET and was verified against REAL Meta deliveries
  // (2026-08-06: every inbound logged "Signature OK" in soft mode), so
  // rejecting mismatches no longer drops legitimate traffic.
  //
  // All three secrets belong to the same Meta app, so accepting any of them
  // keeps this resilient to an env-var mixup without widening the trust domain.
  const signature = request.headers.get("x-hub-signature-256") ?? ""
  const verified = verifyWebhookSignatureAny(rawBody, signature, [
    process.env.INSTAGRAM_APP_SECRET,
    process.env.FACEBOOK_APP_SECRET,
    process.env.META_APP_SECRET,
  ])
  if (!verified) {
    console.warn("[Instagram Webhook] Invalid signature — rejected")
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  let body: any
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  // Process: save to CRM + generate AI response + send reply
  try {
    await processInstagramMessages(body)
  } catch (err) {
    console.error("[Instagram Webhook] Processing error:", err)
  }

  return NextResponse.json({ status: "ok" }, { status: 200 })
}

// ---------------------------------------------------------------------------
// Main processing: CRM + AI Agent + Reply
// ---------------------------------------------------------------------------

async function processInstagramMessages(body: any) {
  const messages = parseInstagramWebhook(body)

  if (messages.length === 0) return

  const supabase = createAdminClient()

  // Alerts and tagging run concurrently with the AI reply but are awaited
  // before returning — Vercel freezes the instance as soon as the webhook
  // responds, which silently kills genuinely fire-and-forget work.
  const background: Promise<unknown>[] = []

  for (const msg of messages) {
    try {
      // --- Deduplication ---
      const { data: existing } = await supabase
        .from("crm_interactions")
        .select("id")
        .eq("channel_message_id", msg.messageId)
        .limit(1)

      if (existing && existing.length > 0) {
        console.log("[Instagram] Duplicate message skipped:", msg.messageId)
        continue
      }

      // --- Find or create the contact by instagram_id ---
      // Meta often delivers the same event twice at once: for a new customer
      // both runs try to create the contact, and the one that loses (23505)
      // uses the contact the other created (see lib/contacts/ingest).
      const findContact = () => findContactBySocialId(supabase, "instagram_id", msg.senderId)
      const resolved = await findOrCreateContact({
        label: "Instagram",
        find: findContact,
        create: async () =>
          await supabase
            .from("crm_contacts")
            .insert({
              first_name: "Instagram",
              last_name: `User ${msg.senderId.slice(-6)}`,
              instagram_id: msg.senderId,
              source: "instagram",
              source_detail: msg.referral
                ? `Pauta: ${msg.referral.headline ?? msg.referral.source_id ?? "Click-to-Instagram"}`
                : null,
              utm_source: msg.referral ? "meta_ctd" : null,
              city: "Medellin",
              status: "active",
              interests: [],
            })
            .select("id")
            .single(),
      })

      // A message that cannot be saved is gone (the webhook answers 200):
      // the alert says which customer and what they wrote.
      const reportLoss = (stage: LostMessage["stage"], error: LostMessage["error"]) =>
        background.push(
          sendLostMessageAlert({
            channel: "instagram",
            stage,
            customerId: msg.senderId,
            text: msg.message,
            mediaKind: msg.media?.kind,
            error,
          })
        )

      if (!resolved.ok) {
        console.error(
          "[Instagram] MESSAGE LOST — contact could not be saved:",
          describeDbError(resolved.error)
        )
        reportLoss("contact", resolved.error)
        continue
      }

      // The contact found or created. The message may still end up on
      // another one (see the save below): after saving, `contactId` is that.
      const foundContactId = resolved.id
      if (resolved.existing) {
        const contactUpdate: Record<string, unknown> = {
          updated_at: new Date().toISOString(),
        }
        // Late attribution: the contact existed before clicking the ad
        if (msg.referral && !resolved.existing.utm_source) {
          contactUpdate.source_detail = `Pauta: ${msg.referral.headline ?? msg.referral.source_id ?? "Click-to-Instagram"}`
          contactUpdate.utm_source = "meta_ctd"
        }
        await supabase
          .from("crm_contacts")
          .update(contactUpdate)
          .eq("id", foundContactId)
      } else {
        console.log("[Instagram] New contact created:", foundContactId)
      }

      // --- Media: download from Meta → store → transcribe/caption ---
      let mediaUrl: string | null = null
      let mediaMime: string | null = null
      let mediaType: string | null = null
      let transcription: string | null = null
      let visionCaption: string | null = null

      if (msg.media) {
        try {
          const stored = await downloadAndStore({
            supabase,
            metaUrl: msg.media.url,
            contactId: foundContactId,
            kind: msg.media.kind,
            mime: msg.media.mime,
          })
          // Trust the bytes, not Meta's attachment type: a shared reel /
          // video story-reply arrives tagged `image` but is really an MP4.
          mediaUrl = stored.url
          mediaMime = stored.mime
          mediaType = stored.kind

          // Audio: the voice note. Video: what is said in the shared reel.
          if (stored.kind === "audio" || stored.kind === "video") {
            transcription = await transcribeAudio({
              audioUrl: stored.url,
              mime: stored.mime,
            })
          }
          if (stored.kind === "image") {
            visionCaption = await captionImage({
              imageUrl: stored.url,
              mime: stored.mime,
            })
          }
        } catch (e) {
          console.error("[Instagram] Media processing failed:", e)
        }
      }

      // --- Save inbound message ---
      // If a merge of duplicate contacts deleted this contact meanwhile
      // (23503), the message goes to the contact that kept the Instagram id.
      const saved = await saveInboundInteraction(
        supabase,
        {
          contact_id: foundContactId,
          type: "instagram_message",
          direction: "inbound",
          subject: null,
          body: msg.message,
          channel_message_id: msg.messageId,
          channel_metadata: {
            sender_id: msg.senderId,
            timestamp: msg.timestamp,
            ...(msg.referral ? { referral: msg.referral } : {}),
          },
          media_url: mediaUrl,
          media_type: mediaType,
          media_mime: mediaMime,
          transcription,
          vision_caption: visionCaption,
          media_caption: msg.media?.title ?? null,
          occurred_at: new Date(msg.timestamp).toISOString(),
        },
        {
          label: "Instagram",
          refindContact: async () => (await findContact())?.id ?? null,
        }
      )
      // "duplicate" = unique guard on channel_message_id (a concurrent
      // retry). "lost" means the customer's message was lost, which must not
      // be logged as a harmless duplicate.
      if (saved.status === "duplicate") {
        console.log("[Instagram] Duplicate webhook suppressed:", msg.messageId)
        continue
      }
      if (saved.status === "lost") {
        console.error("[Instagram] MESSAGE LOST — insert failed:", describeDbError(saved.error))
        reportLoss("message", saved.error)
        continue
      }
      // The contact the message was saved on: the one found above, or the
      // one that kept the Instagram id if a merge deleted it meanwhile.
      // Everything below (alerts, tags, the bot's checks) works on this one.
      const contactId = saved.contactId

      console.log("[Instagram] Inbound saved for:", contactId)

      // Referral-only event (ad click, no text/media): the pauta is already
      // attached to the contact + thread — nothing for alerts or the bot to do.
      if (!msg.message && !msg.media) continue

      // --- HOT ALERT ---
      // Built from the transcription / vision caption too — for a voice note
      // or a photo the raw text field is empty, which made media alerts arrive
      // blank and kept the buying-intent detector from ever firing on them.
      const alertText = describeInbound({
        text: msg.message,
        transcription,
        visionCaption,
        mediaType,
        sharedTitle: msg.media?.title,
      })
      const detection = detectHotMessage(alertText)
      const contactName = `Instagram User ${msg.senderId.slice(-6)}`
      const hotPingFired = detection.isHot

      if (hotPingFired) {
        background.push(
          sendHotAlert({
            adminPhone: ADMIN_PHONE,
            contactName,
            contactId,
            channel: "instagram",
            message: alertText,
            detection,
          }).catch((e) => console.error("[Instagram] Hot alert failed:", e))
        )
      }
      background.push(
        notifyAdminOfNewMessage({
          supabase,
          contactId,
          contactName,
          channel: "instagram",
          message: alertText,
          skip: hotPingFired,
        }).catch((e) => console.error("[Instagram] Notify admin failed:", e))
      )

      // --- AUTO-TAG by intent (fire-and-forget) ---
      const intentInput = transcription
        ? `${msg.message} ${transcription}`.trim()
        : msg.message
      if (intentInput && intentInput.length > 2) {
        background.push(
          classifyIntent(intentInput)
            .then((res) => {
              if (res) return applyIntentTag(supabase, contactId, res.intent, res.confidence)
            })
            .catch((e) => console.error("[Instagram] Intent tag failed:", e))
        )
      }

      // --- AI REPLY GATE: respect per-contact pause + global pause ---
      const gate = await shouldAIReply(supabase, contactId)
      if (!gate.ok) {
        console.log(
          `[Instagram] AI skipped for ${contactId} — reason=${gate.reason}`
        )
        continue
      }

      // --- Get conversation history for context ---
      // Voice notes the team sent from the inbox: let the bot read them.
      await transcribeOutboundAudios(supabase, contactId, "instagram_message")

      const { data: history } = await supabase
        .from("crm_interactions")
        .select(HISTORY_COLUMNS)
        .eq("contact_id", contactId)
        .eq("type", "instagram_message")
        .order("occurred_at", { ascending: false })
        .limit(10)

      // Most RECENT 10, restored to chronological order (ascending+limit
      // returned the oldest 10, so the bot never saw recent turns).
      const conversationHistory = toConversationHistory(
        history ?? [],
        msg.messageId
      )

      // --- Generate AI response (using media context when no text) ---
      const promptForAI = buildAIInput({
        text: msg.message,
        transcription,
        visionCaption,
        mediaType,
        sharedTitle: msg.media?.title,
      })
      if (!promptForAI) {
        // Media we couldn't process and no text — skip the bot silently
        continue
      }
      // If the user came from an ad, tell the bot which one so a bare
      // "info" / "precio?" can be answered in context (parity with WhatsApp).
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

      // AI failed — alert the operator instead of silently sending a canned
      // reply, and let a human take over.
      if (!aiReply) {
        await alertAdminSystemFailure(
          "Bot de IA caído",
          `La IA no pudo responder un Instagram (contacto ${contactId}). Revisa el modelo/credenciales de Anthropic — atiende manualmente mientras tanto.`
        )
        continue
      }

      // The customer wrote again while this reply was being prepared: the run
      // for the newer message answers (it sees this one in its history).
      if (!(await isLatestInbound(supabase, contactId, "instagram_message", msg.messageId))) {
        console.log(`[instagram] Reply skipped for ${contactId} — newer message pending`)
        continue
      }

      // The bot requests a catalog photo with a [FOTO: ...] marker. Strip it
      // out and resolve the real image; the customer gets the text first and
      // the photo right after, like a human asesor would send it.
      // ...then strip the markdown the model still writes: Instagram DM
      // renders no markup at all, so **negrita** reaches the customer as-is.
      // The bot flags what it cannot settle itself with [ASESOR: ...]. Strip
      // the marker and ping the operator, who can answer by replying to that
      // ping in WhatsApp.
      const advisor = extractAdvisorRequest(aiResponse)
      if (advisor.reason) {
        background.push(
          sendAdvisorAlert({
            supabase,
            contactId,
            contactName,
            channel: "instagram",
            reason: advisor.reason,
            customerMessage: alertText,
          }).catch((e) => console.error("[Instagram] Advisor alert failed:", e))
        )
      }
      // A chosen slot comes as [CITA: ...]: save it in the agenda before
      // answering, so the customer is never confirmed a slot that was taken.
      const booking = await applyBookingRequest({
        supabase,
        reply: advisor.text,
        contactId,
        contactName,
        channel: "instagram",
      })
      const { text: rawReply, productName } = extractPhotoRequest(booking.text)
      const replyText = formatReplyForChannel(rawReply, "instagram")
      const photo = productName ? await findProductPhoto(productName) : null
      if (productName && !photo) {
        console.warn("[Instagram] Bot pidió una foto inexistente:", productName)
      }
      const messageText =
        replyText || (photo ? `Te comparto la foto de la ${photo.name} 👇` : "")

      if (!messageText) {
        console.error("[Instagram] Empty AI reply, skipping:", contactId)
        continue
      }

      // --- Send reply via Instagram API ---
      const sent = await sendInstagramMessage(msg.senderId, messageText)

      if (sent.ok) {
        // A failed photo is not a failed reply: the text already went out.
        let photoUrl: string | null = null
        if (photo) {
          const photoSent = await sendInstagramMedia(
            msg.senderId,
            "image",
            photo.imageUrl
          )
          if (photoSent.ok) {
            photoUrl = photo.imageUrl
          } else {
            console.error("[Instagram] Product photo failed:", photoSent.error)
          }
        }

        // If a merge deleted the contact while the AI was thinking, the reply
        // goes to the contact that took over.
        await saveSentReply(
          supabase,
          {
            contact_id: contactId,
            type: "instagram_message",
            direction: "outbound",
            body: messageText,
            media_url: photoUrl,
            media_type: photoUrl ? "image" : null,
            channel_metadata: {
              ai_generated: true,
              recipient_id: msg.senderId,
              ...(photoUrl ? { product_photo: photo?.name } : {}),
            },
            occurred_at: new Date().toISOString(),
          },
          {
            label: "Instagram",
            answering: msg.messageId,
            refindContact: async () => (await findContact())?.id ?? null,
          }
        )
        console.log("[Instagram] AI replied to:", contactId)
      } else {
        console.error("[Instagram] Failed to send reply to:", msg.senderId, sent.error)
        if ([190, 200, 463, 467].includes(Number(sent.errorCode))) {
          await alertAdminSystemFailure(
            "Envío de Instagram fallando",
            `No se pudo enviar la respuesta del bot: ${sent.error}. Probablemente el token de Instagram expiró.`
          )
        }
      }
    } catch (error) {
      console.error("[Instagram] Message processing error:", error)
    }
  }

  // Let alerts and tagging finish before the runtime freezes this instance.
  await Promise.allSettled(background)
}
