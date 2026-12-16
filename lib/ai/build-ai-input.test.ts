// ---------------------------------------------------------------------------
// Tests for what the bot is told about media, and for conversation history.
//
//   npm test
// ---------------------------------------------------------------------------

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  APP_AUTOMATIC_MESSAGE_LABEL,
  NOT_DELIVERED_LABEL,
  UNREADABLE_VOICE_NOTE_LABEL,
  buildAIInput,
  toConversationHistory,
} from "@/lib/ai/build-ai-input"
import { PHONE_MEDIA_KINDS, phoneMediaKind } from "@/lib/whatsapp/phone-media"
import { extractFirstAttachment } from "@/lib/integrations/instagram"

test("a shared reel reaches the bot with its caption", () => {
  const input = buildAIInput({
    text: "",
    mediaType: "video",
    sharedTitle: "¿Otra subida? La Orbea Oiz H30 es una doble suspensión",
  })
  assert.ok(input?.includes("compartio una publicacion o reel"))
  assert.ok(input?.includes("Orbea Oiz H30"))
  // The "I cannot see it" placeholder is only for videos we know nothing about.
  assert.ok(!input?.includes("No puedes verlo"))
})

test("what is said in a video is not presented as the customer speaking", () => {
  const input = buildAIInput({
    mediaType: "video",
    transcription: "la cera dura mas que el aceite",
  })
  assert.ok(input?.includes("Video que envio el cliente"))
  assert.ok(!input?.includes("[Audio del cliente]"))
  assert.ok(
    buildAIInput({ mediaType: "audio", transcription: "hola" })?.includes(
      "[Audio del cliente]: hola"
    )
  )
})

test("a video with nothing readable still gets the ask-them placeholder", () => {
  assert.ok(buildAIInput({ mediaType: "video" })?.includes("No puedes verlo"))
})

test("history keeps what the customer said by voice note and by photo", () => {
  // Rows arrive newest first, as the webhooks query them.
  const history = toConversationHistory([
    { direction: "inbound", body: "y en que colores?", channel_message_id: "m4" },
    { direction: "outbound", body: "Te recomiendo la talla 53." },
    {
      direction: "inbound",
      body: "",
      media_type: "audio",
      transcription: "mido 1,76 y tengo 20 millones",
      channel_message_id: "m2",
    },
    {
      direction: "inbound",
      body: "",
      media_type: "image",
      vision_caption: "una Pinarello roja",
      channel_message_id: "m1",
    },
  ])
  assert.deepEqual(
    history.map((h) => h.role),
    ["user", "user", "assistant", "user"]
  )
  assert.ok(history[0].content.includes("una Pinarello roja"))
  assert.ok(history[1].content.includes("mido 1,76 y tengo 20 millones"))
  assert.equal(history[3].content, "y en que colores?")
})

test("the message being answered is not repeated in the history", () => {
  const history = toConversationHistory(
    [
      { direction: "inbound", body: "precio?", channel_message_id: "now" },
      { direction: "outbound", body: "Hola!" },
    ],
    "now"
  )
  assert.deepEqual(history, [{ role: "assistant", content: "Hola!" }])
})

test("media with no text at all leaves a short trace, not an instruction", () => {
  const history = toConversationHistory([
    { direction: "inbound", body: "", media_type: "video" },
  ])
  assert.deepEqual(history, [
    { role: "user", content: "[El cliente envio un archivo: video]" },
  ])
})

test("shared reels and posts are read, with their caption", () => {
  const reel = extractFirstAttachment([
    {
      type: "ig_reel",
      payload: { url: "https://cdn/x.mp4", title: " La Oiz H30 ", reel_video_id: "1" },
    },
  ])
  assert.equal(reel?.kind, "video")
  assert.equal(reel?.title, "La Oiz H30")

  const post = extractFirstAttachment([
    { type: "ig_post", payload: { url: "https://cdn/x.jpg", title: "Colnago V3" } },
  ])
  assert.equal(post?.kind, "image")
  assert.equal(post?.title, "Colnago V3")

  assert.equal(
    extractFirstAttachment([{ type: "image", payload: { url: "https://cdn/a.jpg" } }])
      ?.title,
    undefined
  )
})

test("an ad referral tells the bot to answer about that ad", async () => {
  const { buildAdContext } = await import("@/lib/ai/build-ai-input")
  assert.equal(buildAdContext(null), "")
  const ctx = buildAdContext({
    headline: "VelocecyclingMDE",
    body: "La Orbea Oiz H30 es una doble suspensión de cross country",
  })
  assert.ok(ctx.includes('desde el anuncio "VelocecyclingMDE"'))
  assert.ok(ctx.includes("Orbea Oiz H30"))
  assert.ok(ctx.includes("No le preguntes que busca"))
  assert.ok(ctx.endsWith("\n\n"))
})

test("the ad stays attached to the first message in later turns", () => {
  const history = toConversationHistory([
    { direction: "inbound", body: "y en talla S?", channel_message_id: "m3" },
    { direction: "outbound", body: "La Oiz H30 esta en $10.499.000." },
    {
      direction: "inbound",
      body: "info",
      channel_message_id: "m1",
      channel_metadata: { referral: { headline: "Veloce", body: "Orbea Oiz H30" } },
    },
  ])
  assert.equal(history.length, 3)
  assert.ok(history[0].content.includes("Orbea Oiz H30"))
  assert.ok(history[0].content.endsWith("info"))
  assert.equal(history[2].content, "y en talla S?")
})

test("history carries voice notes sent by the team", () => {
  const history = toConversationHistory([
    { direction: "inbound", body: "listo, me sirve" },
    { direction: "outbound", body: null, media_type: "audio", transcription: "Te la dejo en diez millones." },
    { direction: "outbound", body: null, media_type: "audio", transcription: null },
  ])
  assert.equal(history.length, 3)
  assert.equal(history[0].role, "assistant")
  assert.match(history[0].content, /no conoces su contenido/)
  assert.match(history[1].content, /Te la dejo en diez millones/)
  assert.equal(history[2].content, "listo, me sirve")
})

test("the WhatsApp Business app's greeting is not presented as the bot's own words", () => {
  const greeting = "¡Hola! Gracias por escribirnos. Cuéntanos qué bici te interesa."
  const history = toConversationHistory(
    [
      {
        direction: "outbound",
        body: greeting,
        channel_metadata: { automated: true, via: "whatsapp_business_app" },
      },
      { direction: "inbound", body: "Hola, info", channel_message_id: "wamid.1" },
    ],
    "wamid.1"
  )
  assert.equal(history.length, 1)
  assert.equal(history[0].role, "assistant")
  assert.ok(history[0].content.startsWith(APP_AUTOMATIC_MESSAGE_LABEL))
  assert.match(history[0].content, /No lo escribiste tu/)
  assert.ok(history[0].content.endsWith(greeting))
})

test("a reply WhatsApp did not deliver is not taken for read", () => {
  const reply = "La Oiz H30 está en $12.900.000. ¿Cuánto mides?"
  const history = toConversationHistory([
    { direction: "inbound", body: "Precio", channel_message_id: "wamid.2" },
    {
      direction: "outbound",
      body: reply,
      channel_metadata: {
        ai_generated: true,
        telnyx_ids: ["tx-1"],
        delivery: { "tx-1": { code: "40015", title: "Blocked as spam - internal", part: "message" } },
      },
    },
    { direction: "inbound", body: "Valor", channel_message_id: "wamid.1" },
  ])
  assert.equal(history[1].role, "assistant")
  assert.match(history[1].content, /^\[Este mensaje NO le llego al cliente.*no lo ha leido\]/)
  assert.ok(history[1].content.endsWith(reply), "the bot still knows what it tried to say")
})

test("only the photo failed: the text stays read, the photo is marked", () => {
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "Te mando una foto 👇",
      channel_metadata: {
        ai_generated: true,
        product_photo: "Oiz H30",
        telnyx_photo_id: "tx-2",
        delivery: { "tx-2": { code: "40008", part: "photo" } },
      },
    },
  ])
  assert.ok(history[0].content.startsWith("Te mando una foto 👇"))
  assert.match(history[0].content, /La foto del producto .* NO le llego al cliente/)
})

test("text and photo both failed (a short WhatsApp outage): both are marked", () => {
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "Está en $12.900.000. Te mando una foto 👇",
      channel_metadata: {
        ai_generated: true,
        product_photo: "Oiz H30",
        telnyx_ids: ["tx-1", "tx-2"],
        telnyx_photo_id: "tx-2",
        delivery: {
          "tx-2": { code: "40008", part: "photo" },
          "tx-1": { code: "40008", part: "message" },
        },
      },
    },
  ])
  assert.match(history[0].content, /^\[Este mensaje NO le llego al cliente/)
  assert.match(history[0].content, /\n\[La foto del producto .* NO le llego al cliente\]$/)
})

test("resent, and the resend failed too: still not taken for read", () => {
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "Hola, claro",
      channel_metadata: {
        ai_generated: true,
        delivery: {
          "tx-1": { code: "40008", part: "message", resent: { at: "t", telnyx_id: "tx-9" } },
          "tx-9": { code: "40008", part: "message", resend_of: "tx-1" },
        },
      },
    },
  ])
  assert.match(history[0].content, /^\[Este mensaje NO le llego al cliente/)
})

test("a reply resent after a failure, or never failed, carries no mark", () => {
  // Newest first, as queried.
  const history = toConversationHistory([
    { direction: "outbound", body: "¿Algo más?", channel_metadata: { ai_generated: true } },
    {
      direction: "outbound",
      body: "Hola, claro",
      channel_metadata: {
        ai_generated: true,
        delivery: { "tx-1": { code: "40008", part: "message", resent: { at: "t", telnyx_id: "tx-9" } } },
      },
    },
  ])
  assert.deepEqual(
    history.map((h) => h.content),
    ["Hola, claro", "¿Algo más?"]
  )
})

test("what a person typed on the shop phone stays as it was", () => {
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "Sí la tenemos en talla M",
      channel_metadata: { human_reply: true, via: "whatsapp_business_app" },
    },
  ])
  assert.equal(history[0].content, "Sí la tenemos en talla M")
})

// --- A file the shop sent from the phone -----------------------------------
// The echo has no media URL and nothing to transcribe. Until 16-dic it had no
// media_type either, so the bot read the placeholder body literally and could
// answer over a price or a promise the asesor had given by voice.

const PHONE_ECHO = { human_reply: true, via: "whatsapp_business_app" }

test("a voice note from the shop phone is not read as text", () => {
  // The row as it was saved before 16-dic: no media_type at all.
  const history = toConversationHistory([
    { direction: "inbound", body: "listo, entonces cuánto quedó?" },
    {
      direction: "outbound",
      body: "[audio enviado desde el celular]",
      channel_metadata: PHONE_ECHO,
    },
  ])
  assert.equal(history[0].role, "assistant")
  assert.match(history[0].content, /le envio una nota de voz/)
  assert.match(history[0].content, /no conoces su contenido/)
  assert.match(history[0].content, /\[ASESOR:/)
  assert.ok(
    !history[0].content.includes("enviado desde el celular"),
    "the literal placeholder never reaches the model"
  )
})

test("a voice note saved with its kind gets the label once, not twice", () => {
  // The row as it is saved from 16-dic: kind and placeholder body together.
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "[audio enviado desde el celular]",
      media_type: "audio",
      channel_metadata: PHONE_ECHO,
    },
  ])
  assert.equal(history.length, 1)
  assert.equal(history[0].content, UNREADABLE_VOICE_NOTE_LABEL)
})

test("a transcribed voice note still wins over the placeholder", () => {
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "[audio enviado desde el celular]",
      media_type: "audio",
      transcription: "Te la dejo en nueve millones ochocientos",
      channel_metadata: PHONE_ECHO,
    },
  ])
  assert.match(history[0].content, /nueve millones ochocientos/)
  assert.ok(!history[0].content.includes("no conoces su contenido"))
})

test("a photo from the shop phone says the bot does not know what it shows", () => {
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "[image enviado desde el celular]",
      media_type: "image",
      channel_metadata: PHONE_ECHO,
    },
  ])
  assert.match(history[0].content, /le envio una foto/)
  assert.match(history[0].content, /no sabes que muestra/)
  assert.match(history[0].content, /\[ASESOR:/)
})

test("a photo the BOT sent is not labelled as an asesor's file", () => {
  // The bot's own replies carry media_type 'image' too (process-inbound.ts),
  // and it does know what that photo shows: it asked for it with [FOTO:].
  // Keying the label on media_type instead of the body would mislabel every
  // one of them.
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "La Oiz H30 está en $12.900.000. Te mando una foto 👇",
      media_type: "image",
      channel_metadata: { ai_generated: true, product_photo: "Oiz H30" },
    },
  ])
  assert.equal(history[0].content, "La Oiz H30 está en $12.900.000. Te mando una foto 👇")
  assert.ok(!history[0].content.includes("asesor de Veloce"))
})

test("a video and a document from the phone are labelled, a sticker plainly", () => {
  const history = toConversationHistory([
    { direction: "outbound", body: "[sticker enviado desde el celular]", channel_metadata: PHONE_ECHO },
    { direction: "outbound", body: "[document enviado desde el celular]", channel_metadata: PHONE_ECHO },
    { direction: "outbound", body: "[video enviado desde el celular]", channel_metadata: PHONE_ECHO },
  ])
  assert.match(history[0].content, /le envio un video/)
  assert.match(history[1].content, /le envio un documento/)
  assert.match(history[2].content, /le envio un sticker/)
  assert.ok(
    !history[2].content.includes("[ASESOR:"),
    "a sticker carries no promise: nothing to escalate"
  )
})

test("an unknown kind from the phone falls back to 'un archivo'", () => {
  // telnyx.ts writes "[archivo enviado desde el celular]" when WhatsApp sends
  // no type at all.
  const history = toConversationHistory([
    { direction: "outbound", body: "[archivo enviado desde el celular]", channel_metadata: PHONE_ECHO },
  ])
  assert.match(history[0].content, /le envio un archivo/)
  assert.match(history[0].content, /\[ASESOR:/)
})

test("only a message from the phone is relabelled, and only outbound", () => {
  assert.equal(phoneMediaKind("[audio enviado desde el celular]"), "audio")
  assert.equal(phoneMediaKind("  [Image enviado desde el celular] "), "image")
  // Things that must NOT match: the bot's own bracketed labels, and a customer
  // or an asesor who happens to write about an audio.
  assert.equal(phoneMediaKind(null), null)
  assert.equal(phoneMediaKind("te mando el audio enviado desde el celular"), null)
  assert.equal(phoneMediaKind("[audio enviado desde el celular] mira esto"), null)
  assert.equal(phoneMediaKind(APP_AUTOMATIC_MESSAGE_LABEL), null)
  assert.equal(phoneMediaKind(NOT_DELIVERED_LABEL), null)
  assert.equal(phoneMediaKind("[Audio del cliente]: hola"), null)

  // A customer's message is never turned into "an asesor sent a file".
  const history = toConversationHistory([
    { direction: "inbound", body: "[audio enviado desde el celular]", channel_message_id: "m9" },
  ])
  assert.equal(history[0].role, "user")
  assert.ok(!history[0].content.includes("asesor de Veloce"))
})

test("a voice note from the phone that WhatsApp did not deliver is marked too", () => {
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "[audio enviado desde el celular]",
      media_type: "audio",
      channel_metadata: {
        ...PHONE_ECHO,
        telnyx_ids: ["tx-7"],
        delivery: { "tx-7": { code: "40008", part: "message" } },
      },
    },
  ])
  assert.ok(history[0].content.startsWith(NOT_DELIVERED_LABEL))
  assert.match(history[0].content, /no conoces su contenido/)
})

test("a placeholder is never shown raw, not even on the automated path", () => {
  // Today echo-kind.ts keeps these apart (a placeholder is too short and too
  // bracketed to pass for a greeting), but nothing here depends on that: a
  // placeholder flagged automated must still be labelled, not pasted after
  // "[Mensaje automatico...]".
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "[audio enviado desde el celular]",
      channel_metadata: { automated: true, via: "whatsapp_business_app" },
    },
    {
      direction: "outbound",
      body: "¡Hola! Gracias por escribirnos.",
      channel_metadata: { automated: true, via: "whatsapp_business_app" },
    },
  ])
  assert.ok(history[1].content.includes("nota de voz"))
  assert.ok(!history[1].content.includes("enviado desde el celular"))
  assert.ok(history[0].content.startsWith(APP_AUTOMATIC_MESSAGE_LABEL), "a real greeting is untouched")
})

test("what the asesor typed with the photo is kept, and the photo announced", () => {
  // WhatsApp puts a photo's caption in image.caption, so those words do reach
  // us — telling the bot it knows nothing would be a lie, and would push it to
  // escalate over a price it was given.
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "Esta es la F7 talla 53, te la dejo en $21.900.000",
      media_type: "image",
      channel_metadata: PHONE_ECHO,
    },
  ])
  assert.match(history[0].content, /\$21\.900\.000/)
  assert.match(history[0].content, /le envio una foto/)
})

test("a file from the phone is known by its kind, with no placeholder body", () => {
  // The structural mark of an echo: a kind and NO url (there is no file to
  // fetch). Every other outbound writer sets both columns or neither.
  const history = toConversationHistory([
    {
      direction: "outbound",
      body: "",
      media_type: "document",
      channel_metadata: PHONE_ECHO,
    },
  ])
  assert.match(history[0].content, /le envio un documento/)
})

test("a location or a contact card from the phone no longer vanishes", () => {
  // These have no key of their own in the webhook, so they used to be saved
  // with an empty body and disappeared from the thread entirely.
  const history = toConversationHistory([
    { direction: "outbound", body: "[contacts enviado desde el celular]", channel_metadata: PHONE_ECHO },
    { direction: "outbound", body: "[location enviado desde el celular]", channel_metadata: PHONE_ECHO },
  ])
  assert.match(history[0].content, /le envio una ubicacion/)
  assert.match(history[1].content, /le envio un contacto/)
})

test("every kind the phone can send gets a label, none reaches the model raw", () => {
  // The guard against drift: the string is built in telnyx.ts and read here.
  // Loop the whole list rather than hardcoding it on this side, so adding a
  // kind there cannot leave this one behind.
  for (const kind of [...PHONE_MEDIA_KINDS, "location", "contacts", "reaction", "archivo"]) {
    const body = `[${kind} enviado desde el celular]`
    assert.equal(phoneMediaKind(body), kind, `${kind}: parsed back`)
    const [turn] = toConversationHistory([
      { direction: "outbound", body, channel_metadata: PHONE_ECHO },
    ])
    assert.ok(turn, `${kind}: kept in history`)
    assert.match(turn.content, /^\[Un asesor de Veloce le envio /, `${kind}: labelled`)
    assert.ok(!turn.content.includes("enviado desde el celular"), `${kind}: placeholder dropped`)
  }
})
