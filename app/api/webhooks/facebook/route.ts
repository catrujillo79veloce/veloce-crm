import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { verifyWebhookSignatureAny } from "@/lib/integrations/webhook-verify"
import {
  fetchLeadData,
  parseLeadgenWebhook,
  sendFacebookMessage,
  sendFacebookMedia,
} from "@/lib/integrations/facebook"
import { extractPhotoRequest, findProductPhoto } from "@/lib/ai/product-photo"
import { applyBookingRequest } from "@/lib/ai/agenda"
import { extractAdvisorRequest, sendAdvisorAlert } from "@/lib/ai/escalation"
import { formatReplyForChannel } from "@/lib/ai/format-reply"
import {
  extractFirstAttachment,
  normalizeMessengerReferral,
} from "@/lib/integrations/instagram"
import { downloadAndStore } from "@/lib/integrations/media-storage"
import { generateAgentResponse } from "@/lib/ai/veloce-agent"
import { askNote, getCityContext, saveCustomerCity, settleCity } from "@/lib/ai/customer-city"
import { detectHotMessage, sendHotAlert } from "@/lib/ai/hot-detector"
import { notifyAdminOfNewMessage, alertAdminSystemFailure } from "@/lib/ai/notify-admin"
import { shouldAIReply } from "@/lib/ai/should-reply"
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
import { dbErrorSummary, describeDbError } from "@/lib/contacts/identity"
import {
  findContactBySocialId,
  findOrCreateContact,
  saveInboundInteraction,
  saveSentReply,
} from "@/lib/contacts/ingest"
import { saveLeadAdSubmission } from "@/lib/contacts/lead-ads"
import { sendLostMessageAlert, type LostMessage } from "@/lib/contacts/loss-alert"

// Allow up to 60s for AI response generation + Facebook send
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

  if (mode === "subscribe" && token === process.env.FACEBOOK_VERIFY_TOKEN) {
    console.log("[Facebook Webhook] Verification successful")
    return new NextResponse(challenge, { status: 200 })
  }

  console.warn("[Facebook Webhook] Verification failed")
  return NextResponse.json({ error: "Forbidden" }, { status: 403 })
}

// ---------------------------------------------------------------------------
// POST - Receive Facebook Lead Ads + Messenger events
// ---------------------------------------------------------------------------

export async function POST(request: NextRequest) {
  const rawBody = await request.text()

  // Signature verification — STRICT (fail closed).
  //
  // This used to be `if (appSecret && !verify(...))`, which silently accepted
  // every unsigned payload the moment FACEBOOK_APP_SECRET went missing. All
  // three secrets belong to the same Meta app, so accepting any of them keeps
  // this resilient to an env-var mixup without widening the trust domain.
  const signature = request.headers.get("x-hub-signature-256") ?? ""
  const verified = verifyWebhookSignatureAny(rawBody, signature, [
    process.env.FACEBOOK_APP_SECRET,
    process.env.META_APP_SECRET,
    process.env.INSTAGRAM_APP_SECRET,
  ])

  if (!verified) {
    console.warn("[Facebook Webhook] Invalid signature — rejected")
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  let body: any
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  // Route based on object type
  try {
    if (body.object === "page") {
      // Messenger events come with object: "page"
      await processMessengerMessages(body)
    } else if (body.entry?.[0]?.changes?.[0]?.field === "leadgen") {
      // Lead Ads events
      await processLeadgenEvents(body)
    } else {
      // Try both - sometimes mixed
      await processMessengerMessages(body)
      await processLeadgenEvents(body)
    }
  } catch (err) {
    console.error("[Facebook Webhook] Processing error:", err)
  }

  return NextResponse.json({ status: "ok" }, { status: 200 })
}

// ---------------------------------------------------------------------------
// Messenger processing: CRM + AI Agent + Reply
// ---------------------------------------------------------------------------

async function processMessengerMessages(body: any) {
  const entries = body?.entry ?? []
  const supabase = createAdminClient()

  // Alerts and tagging run concurrently with the AI reply but are awaited
  // before returning — Vercel freezes the instance as soon as the webhook
  // responds, which silently kills genuinely fire-and-forget work.
  const background: Promise<unknown>[] = []

  for (const entry of entries) {
    const messagingEvents = entry?.messaging ?? []

    for (const event of messagingEvents) {
      try {
        // Skip echo messages (sent by the page itself)
        if (event.message?.is_echo) continue

        const text: string = event.message?.text ?? ""
        const attachments = event.message?.attachments ?? []
        const media = extractFirstAttachment(attachments)
        // The referral can ride on the message (CTM ad opening a new thread)
        // or arrive as a standalone messaging_referrals / postback event when
        // the user clicks an ad into an existing thread (no message attached).
        const referral = normalizeMessengerReferral(event)

        // Need at least text, media, or an ad referral to proceed
        if (!text && !media && !referral) continue

        const senderId: string = event.sender?.id ?? ""
        const timestamp: number = event.timestamp ?? Date.now()
        // Standalone referral events have no mid — synthesize a stable id for dedup
        const messageId: string =
          event.message?.mid ?? `fbref-${senderId}-${timestamp}`

        if (!senderId || !messageId) continue

        // --- Deduplication ---
        const { data: existing } = await supabase
          .from("crm_interactions")
          .select("id")
          .eq("channel_message_id", messageId)
          .limit(1)

        if (existing && existing.length > 0) {
          console.log("[Messenger] Duplicate skipped:", messageId)
          continue
        }

        // --- Find or create the contact by facebook_id ---
        // Two runs for a new customer (a retry, two messages at once) both
        // try to create the contact: the one that loses (23505) uses the
        // contact the other created (see lib/contacts/ingest).
        const findContact = () => findContactBySocialId(supabase, "facebook_id", senderId)
        const resolved = await findOrCreateContact({
          label: "Messenger",
          find: findContact,
          create: async () =>
            await supabase
              .from("crm_contacts")
              .insert({
                first_name: "Facebook",
                last_name: `User ${senderId.slice(-6)}`,
                facebook_id: senderId,
                source: "facebook_lead_ads",
                source_detail: referral
                  ? `Pauta: ${referral.headline ?? referral.source_id ?? "Click-to-Messenger"}`
                  : "messenger",
                utm_source: referral ? "meta_ctm" : null,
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
              channel: "messenger",
              stage,
              customerId: senderId,
              text,
              mediaKind: media?.kind,
              error,
            })
          )

        if (!resolved.ok) {
          console.error(
            "[Messenger] MESSAGE LOST — contact could not be saved:",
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
          if (referral && !resolved.existing.utm_source) {
            contactUpdate.source_detail = `Pauta: ${referral.headline ?? referral.source_id ?? "Click-to-Messenger"}`
            contactUpdate.utm_source = "meta_ctm"
          }
          await supabase
            .from("crm_contacts")
            .update(contactUpdate)
            .eq("id", foundContactId)
        } else {
          console.log("[Messenger] New contact:", foundContactId)
        }

        // --- Media: download → store → transcribe/caption ---
        let mediaUrl: string | null = null
        let mediaMime: string | null = null
        let mediaType: string | null = null
        let transcription: string | null = null
        let visionCaption: string | null = null

        if (media) {
          try {
            const stored = await downloadAndStore({
              supabase,
              metaUrl: media.url,
              contactId: foundContactId,
              kind: media.kind,
              mime: media.mime,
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
            console.error("[Messenger] Media processing failed:", e)
          }
        }

        // --- Save inbound ---
        // If a merge of duplicate contacts deleted this contact meanwhile
        // (23503), the message goes to the contact that kept the Facebook id.
        const saved = await saveInboundInteraction(
          supabase,
          {
            contact_id: foundContactId,
            type: "facebook_message",
            direction: "inbound",
            body: text,
            channel_message_id: messageId,
            channel_metadata: {
              sender_id: senderId,
              timestamp,
              ...(referral ? { referral } : {}),
            },
            media_url: mediaUrl,
            media_type: mediaType,
            media_mime: mediaMime,
            transcription,
            vision_caption: visionCaption,
            media_caption: media?.title ?? null,
            occurred_at: new Date(timestamp).toISOString(),
          },
          {
            label: "Messenger",
            refindContact: async () => (await findContact())?.id ?? null,
          }
        )
        // "duplicate" = unique index on channel_message_id (a concurrent Meta
        // retry already owns this message). "lost" means the customer's
        // message was lost and must not be logged as a duplicate.
        if (saved.status === "duplicate") {
          console.log("[Messenger] Duplicate webhook suppressed:", messageId)
          continue
        }
        if (saved.status === "lost") {
          console.error("[Messenger] MESSAGE LOST — insert failed:", describeDbError(saved.error))
          reportLoss("message", saved.error)
          continue
        }
        // The contact the message was saved on: the one found above, or the
        // one that kept the Facebook id if a merge deleted it meanwhile.
        // Everything below (alerts, tags, the bot's checks) works on this one.
        const contactId = saved.contactId

        // Referral-only event (ad click, no text/media): the pauta is already
        // attached to the contact + thread — nothing for alerts or the bot to do.
        if (!text && !media) continue

        // --- HOT ALERT ---
        // Built from the transcription / vision caption too — for a voice note
        // or a photo the raw text field is empty, which made media alerts
        // arrive blank and kept the buying-intent detector from firing on them.
        const alertText = describeInbound({
          text,
          transcription,
          visionCaption,
          sharedTitle: media?.title,
          mediaType,
        })
        const detection = detectHotMessage(alertText)
        const contactName = `Facebook User ${senderId.slice(-6)}`
        const hotPingFired = detection.isHot

        if (hotPingFired) {
          background.push(
            sendHotAlert({
              adminPhone: ADMIN_PHONE,
              contactName,
              contactId,
              channel: "facebook",
              message: alertText,
              detection,
            }).catch((e) => console.error("[Messenger] Hot alert failed:", e))
          )
        }
        background.push(
          notifyAdminOfNewMessage({
            supabase,
            contactId,
            contactName,
            channel: "facebook",
            message: alertText,
            skip: hotPingFired,
          }).catch((e) => console.error("[Messenger] Notify admin failed:", e))
        )

        // --- AUTO-TAG by intent (fire-and-forget) ---
        const intentInput = transcription
          ? `${text} ${transcription}`.trim()
          : text
        if (intentInput && intentInput.length > 2) {
          background.push(
            classifyIntent(intentInput)
              .then((res) => {
                if (res)
                  return applyIntentTag(
                    supabase,
                    contactId,
                    res.intent,
                    res.confidence
                  )
              })
              .catch((e) => console.error("[Messenger] Intent tag failed:", e))
          )
        }

        // --- AI REPLY GATE: respect per-contact pause + global pause ---
        const gate = await shouldAIReply(supabase, contactId)
        if (!gate.ok) {
          console.log(
            `[Messenger] AI skipped for ${contactId} — reason=${gate.reason}`
          )
          continue
        }

        // --- Conversation history ---
        // Voice notes the team sent from the inbox: let the bot read them.
        await transcribeOutboundAudios(supabase, contactId, "facebook_message")

        const { data: history } = await supabase
          .from("crm_interactions")
          .select(HISTORY_COLUMNS)
          .eq("contact_id", contactId)
          .eq("type", "facebook_message")
          .order("occurred_at", { ascending: false })
          .limit(10)

        // Most RECENT 10, restored to chronological order (ascending+limit
        // returned the oldest 10, so the bot never saw recent turns).
        const conversationHistory = toConversationHistory(
          history ?? [],
          messageId
        )

        // --- AI response (using media context when no text) ---
        const promptForAI = buildAIInput({
          text,
          transcription,
          visionCaption,
          mediaType,
          sharedTitle: media?.title,
        })
        if (!promptForAI) {
          continue
        }
        // If the user came from an ad, tell the bot which one so a bare
        // "info" / "precio?" can be answered in context (parity with WhatsApp).
        const adContext = buildAdContext(referral)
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
            `La IA no pudo responder un Messenger (contacto ${contactId}). Revisa el modelo/credenciales de Anthropic — atiende manualmente mientras tanto.`
          )
          continue
        }

        // The customer wrote again while this reply was being prepared: the run
        // for the newer message answers (it sees this one in its history).
        if (!(await isLatestInbound(supabase, contactId, "facebook_message", messageId))) {
          console.log(`[facebook] Reply skipped for ${contactId} — newer message pending`)
          continue
        }

        // The bot requests a catalog photo with a [FOTO: ...] marker. Strip it
        // out and resolve the real image; the customer gets the text first and
        // the photo right after, like a human asesor would send it.
        // ...then strip the markdown the model still writes: Messenger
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
              channel: "facebook",
              reason: advisor.reason,
              customerMessage: alertText,
            }).catch((e) => console.error("[Messenger] Advisor alert failed:", e))
          )
        }
        // A chosen slot comes as [CITA: ...]: save it in the agenda before
        // answering, so the customer is never confirmed a slot that was taken.
        const booking = await applyBookingRequest({
          supabase,
          reply: advisor.text,
          contactId,
          contactName,
          channel: "facebook",
        })
        const { text: rawReply, productName } = extractPhotoRequest(booking.text)
        const replyText = formatReplyForChannel(rawReply, "messenger")
        const photo = productName ? await findProductPhoto(productName) : null
        if (productName && !photo) {
          console.warn("[Messenger] Bot pidió una foto inexistente:", productName)
        }
        const messageText =
          replyText ||
          (photo ? `Te comparto la foto de la ${photo.name} 👇` : "")

        if (!messageText) {
          console.error("[Messenger] Empty AI reply, skipping:", contactId)
          continue
        }

        // --- Send via Messenger ---
        const sent = await sendFacebookMessage(senderId, messageText)

        if (sent.ok) {
          // A failed photo is not a failed reply: the text already went out.
          let photoUrl: string | null = null
          if (photo) {
            const photoSent = await sendFacebookMedia(
              senderId,
              "image",
              photo.imageUrl
            )
            if (photoSent.ok) {
              photoUrl = photo.imageUrl
            } else {
              console.error("[Messenger] Product photo failed:", photoSent.error)
            }
          }

          // If a merge deleted the contact while the AI was thinking, the
          // reply goes to the contact that took over.
          await saveSentReply(
            supabase,
            {
              contact_id: contactId,
              type: "facebook_message",
              direction: "outbound",
              body: messageText,
              media_url: photoUrl,
              media_type: photoUrl ? "image" : null,
              channel_metadata: {
                ai_generated: true,
                recipient_id: senderId,
                ...(photoUrl ? { product_photo: photo?.name } : {}),
              },
              occurred_at: new Date().toISOString(),
            },
            {
              label: "Messenger",
              answering: messageId,
              refindContact: async () => (await findContact())?.id ?? null,
            }
          )
          console.log("[Messenger] AI replied to:", contactId)
        } else {
          console.error("[Messenger] Send failed:", senderId, sent.error)
          if ([190, 200, 463, 467].includes(Number(sent.errorCode))) {
            await alertAdminSystemFailure(
              "Envío de Messenger fallando",
              `No se pudo enviar la respuesta del bot: ${sent.error}. Probablemente el token de la página de Facebook expiró.`
            )
          }
        }
      } catch (error) {
        console.error("[Messenger] Event error:", error)
      }
    }
  }

  // Let alerts and tagging finish before the runtime freezes this instance.
  await Promise.allSettled(background)
}

// ---------------------------------------------------------------------------
// Lead Ads processing
// ---------------------------------------------------------------------------

async function processLeadgenEvents(body: any) {
  const events = parseLeadgenWebhook(body)

  if (events.length === 0) return

  const supabase = createAdminClient()

  for (const event of events) {
    try {
      // Meta can deliver the same lead more than once (a slow answer, a
      // double subscription). The lead id is saved on its interaction
      // (channel_message_id): a lead already handled is not turned into a
      // second lead.
      const { data: seen } = await supabase
        .from("crm_interactions")
        .select("id")
        .eq("channel_message_id", event.leadgenId)
        .limit(1)
      if (seen && seen.length > 0) {
        console.log("[Facebook] Lead already processed:", event.leadgenId)
        continue
      }

      const leadData = await fetchLeadData(event.leadgenId)
      if (!leadData) {
        console.error("[Facebook] Could not fetch lead data for:", event.leadgenId)
        continue
      }

      // Contact, interaction (which claims the lead id) and lead: see
      // lib/contacts/lead-ads. Two deliveries of one lead give one lead.
      const result = await saveLeadAdSubmission(supabase, {
        event,
        lead: leadData,
        pickMember: () => getNextRoundRobinMember(supabase),
      })
      if (result.status === "duplicate") {
        console.log("[Facebook] Lead already processed (concurrent delivery):", event.leadgenId)
        continue
      }
      if (result.status === "lost") {
        // The webhook answers 200 whatever happens: Meta will not resend it.
        console.error(
          "[Facebook] LEAD LOST — contact or lead could not be saved:",
          describeDbError(result.error)
        )
        await alertAdminSystemFailure(
          "Lead de Facebook perdido",
          `No se guardó el formulario de Facebook de ${leadData.name || leadData.email || leadData.phone || "una persona sin nombre"} (${dbErrorSummary(result.error)}). Búscalo en los clientes potenciales de ese formulario en Meta.`,
          { subject: event.leadgenId }
        ).catch((e) => console.error("[Facebook] Loss alert failed:", e))
        continue
      }
      if (result.existing) {
        console.log("[Facebook] Lead for an existing contact:", result.contactId)
      }
      console.log("[Facebook] Lead processed:", result.contactId, leadData.name)
    } catch (error) {
      console.error("[Facebook] Event processing error:", error)
    }
  }
}

async function getNextRoundRobinMember(
  supabase: ReturnType<typeof createAdminClient>
): Promise<string | null> {
  try {
    const { data: members } = await supabase
      .from("crm_team_members")
      .select("id")
      .eq("is_active", true)

    if (!members || members.length === 0) return null

    const memberIds = members.map((m) => m.id)

    const { data: leadCounts } = await supabase
      .from("crm_leads")
      .select("assigned_to")
      .in("assigned_to", memberIds)
      .in("status", ["new", "contacted", "qualified", "proposal", "negotiation"])

    const countMap = new Map<string, number>()
    for (const id of memberIds) {
      countMap.set(id, 0)
    }
    for (const lead of leadCounts ?? []) {
      if (lead.assigned_to) {
        countMap.set(lead.assigned_to, (countMap.get(lead.assigned_to) ?? 0) + 1)
      }
    }

    let minCount = Infinity
    let selectedId: string | null = null

    countMap.forEach((count, id) => {
      if (count < minCount) {
        minCount = count
        selectedId = id
      }
    })

    return selectedId
  } catch (error) {
    console.error("[Facebook] Round-robin assignment error:", error)
    return null
  }
}
