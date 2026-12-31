# CRM de Veloce — contexto para trabajar en este repositorio

Estado al 13 de diciembre de 2026. Este archivo resume qué hace el sistema, qué se
ha cambiado y qué está pendiente. `ESTADO_Y_PLAN.md` (abril) e
`INFORME_AUDITORIA_2026-08-14.md` son históricos: si contradicen esto, vale esto.

No escribir aquí ni en ningún archivo del repositorio llaves, tokens, datos de
pago ni teléfonos personales. El repositorio es público mientras no se cambie.

## Reglas de trabajo con Carlos (dueño de Veloce)

- Hablarle en español, corto y sin jerga técnica. Usa mucho la voz y el celular.
- **Publicar a producción solo con su sí expreso.** Subir a `main` despliega en
  producción (Vercel, ~2 minutos). Flujo: rama → pruebas → vista previa de Vercel
  compilada → preguntarle → fast-forward a `main`.
- Cambios en la base de datos de producción: solo aditivos sin preguntar
  (funciones, índices); cualquier cambio de datos o de reglas, preguntarle.
- No manejar llaves ni contraseñas por él: se le guía paso a paso.
- En textos públicos no poner su nombre; al describir el centro de entrenamiento
  no mencionar la marca del simulador.
- Antes de publicar: `npx tsc --noEmit` y `npm test` (unas 350 pruebas, `tsx --test`).
  `next build` local falla por las fuentes de Google sin red; confiar en la
  vista previa de Vercel.

## Qué es

Next.js 14.2.35 (App Router) + Supabase (proyecto `veloce-cycling`, compartido
con la app de entrenamiento, proyecto Vercel `veloce-cycling`) + Vercel (proyecto
`veloce-crm`, dominio `crm.bicicletasveloce.com`). Bandeja de WhatsApp, Instagram
y Messenger, contactos, leads, agenda y un bot de ventas (Anthropic, modelo en
`lib/ai/veloce-agent.ts`; transcripción con Whisper).

## Cómo funciona el bot hoy

Entrada: `app/api/webhooks/{whatsapp,instagram,facebook}/route.ts`. Guardan el
mensaje, transcriben audios / describen fotos, pasan el filtro
`shouldAIReply` y llaman a `generateAgentResponse`.

El prompt se arma con (`lib/ai/`):
- `veloce-agent.ts`: manual fijo (marcas, horarios, reglas de venta, comunidad).
- `web-catalog.ts` + `catalog-context.ts`: productos y precios leídos en vivo de
  `bicicletasveloce.com` (lista `const productos` en el HTML; caché 10 min) más
  los servicios de `crm_products`.
- `campaigns.ts`: anuncios de Meta activos (`crm_app_settings.active_campaigns`).
  Una tarea programada semanal (lunes) los actualiza; "activo" = con impresiones
  en los últimos 3 días, no solo estado ACTIVE.
- `payments.ts`: medios de pago (`crm_app_settings.payment_info`). No hay Nequi.
  Los datos viven en la base, no en el código.
- `agenda.ts`: cupos reales de la agenda (`crm_appointment_services`,
  `crm_appointments`, días cerrados en `agenda_closed_dates`).

Marcas que el bot escribe y el sistema quita antes de enviar:
`[FOTO: producto]`, `[ASESOR: motivo]` (avisa al operador por WhatsApp),
`[CITA: servicio | fecha hora | nombre]` (crea la cita en la agenda),
`[CIUDAD: municipio]` (guarda la ciudad en la ficha).

**Ciudad del cliente** (`customer-city.ts`, `lib/contacts/city.ts`, migración 011;
28-dic). `crm_contacts.city` es obligatoria y todo contacto nace con "Medellin":
sola no dice nada (los 1.200 contactos decían Medellín, incluidos los de los
anuncios de Cali y Bogotá). La que vale es la que trae `city_source`: `customer`
(la dijo en el chat), `form` (formulario de Meta) o `team` (la escribieron en el
CRM; el bot no la pisa). Vacía = nadie la ha confirmado y la ficha dice "Ciudad
sin confirmar". El bot la pregunta UNA vez, como pregunta de cierre, en la
primera respuesta con información de un producto; que ya se preguntó se lee de
los mensajes propios (últimos 10), no se le deja al modelo. Tampoco que la haga:
el modelo se la saltaba (28-dic, prueba de Carlos), así que va además como nota
junto al mensaje del cliente y, si la respuesta trae un precio y no la hizo,
`settleCity` la agrega al final (no si hay `[ASESOR:]`/`[CITA:]`, si habla de
taller, citas o pagos, o si el cliente ya nombró una ciudad). Se guarda sin tildes
("Bogota") porque el filtro de audiencias no las ignora. Si la ficha no se puede
leer, el bot contesta sin preguntar. Al fusionar dos contactos queda la del que
se conserva. Ventas por zona: `select city, source_detail, count(*) from
crm_contacts where city_source is not null group by 1, 2 order by 3 desc`.

Otras piezas:
- Agenda (`lib/appointments/`, 26-dic): el equipo puede poner una cita a
  cualquier hora con «Otra hora» (`any_time`); el bot sigue solo con los
  horarios de `crm_service_windows`. Esas citas ocupan cupo: por personas a la
  vez, y en el taller (franja más larga que el servicio) por DÍA, a la hora que
  sea. La pantalla y el bot leen los mismos días cerrados (`closed-dates.ts`);
  «Otra hora» sí deja usar un día cerrado, con aviso.
  Un día con horario corto (31-dic: 10 AM–3 PM) va en DOS sitios: `SPECIAL_HOURS`
  (`closed-dates.ts`; el bot no ofrece ni agenda nada fuera de esas horas) y
  `SPECIAL_DAYS` (`lib/ai/season.ts`; lo que le dice al cliente).
  El mismo par sirve para un día sin clases: el lunes 4-ene va de 10 AM a 7 PM
  y así quedan fuera las de 6, 7 y 8 AM. Un día cerrado del todo (sábado 2-ene)
  va en `agenda_closed_dates` y en `SPECIAL_DAYS`.
- `escalation.ts`: el operador puede contestar un aviso deslizando en WhatsApp y
  la respuesta le llega al cliente (`crm_admin_alerts`).
- `auto-followup.ts`: seguimiento automático 9 AM y ~6 PM (crons en
  `vercel.json`). Solo si el bot escribió de último y el cliente lleva 8–23 h en
  silencio; nunca si una persona escribió de último ni si alguna copia del
  contacto está en `do_not_contact`. Interruptor:
  `crm_app_settings.followup_messages_enabled`.
- `/api/cron/followups` (~8 AM, sin IA, no escribe a clientes), tres pasos:
  1) crea/avanza el lead de cada contacto "caliente" (`pipeline.ts`). Solo
  cuenta lo posterior al último lead cerrado (ganado/perdido): con todos
  cerrados, crea uno nuevo solo por otra etiqueta caliente o una reserva
  posterior al cierre, y una compra vieja no marca 'won' un lead nuevo ni
  tapa una reserva nueva. Un lead 'won' queda con la fecha de la venta
  (`completed_at` de la reserva). Una etiqueta se pone una sola vez: si el
  cliente vuelve con el mismo interés, el lead perdido no se reabre solo.
  2) crea tareas "Seguir cliente interesado" (`followups.ts`, máximo 15 por
  corrida, asignadas al admin activo: `assigned_to` y `created_by` son
  obligatorios; sin miembro activo no crea ninguna y lo dice en el log; si la
  base rechaza una inserción por algo que se repetiría, corta en vez de fallar
  con cada contacto). Una por silencio, contado desde el último mensaje DEL
  CLIENTE (un mensaje de la tienda o una campaña no abre otro): si alguien
  cancela o completa la tarea, no vuelve hasta que el cliente escriba otra
  vez; nada para contactos
  `do_not_contact` o `merged`, ni con todos sus leads cerrados. 3) arma el resumen (máximo 20 tareas, nombra 6 y "…y N
  más": ~12 líneas; con más de 20 abiertas el título dice 20) y lo manda SOLO
  por WhatsApp desde el número viejo de Meta, como texto libre (sin plantilla
  ni push): con la ventana de 24 h cerrada Meta lo rechaza, queda
  `digestSent: false` y no se reintenta. Hasta el 14-dic se cortaba a los 60 s
  en el paso 1 y, aunque hubiera llegado, cada tarea fallaba (faltaban esas dos
  columnas): nunca hubo tareas ni resumen. Ahora (`hot-contacts.ts`) va de los
  etiquetados más recientes a los más viejos, 6 a la vez; `maxDuration` 60 s
  (Fluid compute sin confirmar) y los límites de cada paso salen de ese número
  (40 % y dos tercios). Sin índice único de tareas: dos corridas a la vez
  pueden repetir una tarea (raro); un índice así haría fallar la fusión de
  contactos cuando las dos copias tienen tarea abierta. Resultado en el log
  `[CronFollowups]`.
  Interruptores: `followup_auto_create`, `followup_digest_enabled`.
- `should-reply.ts`: si alguien del equipo escribe desde el CRM, el bot se pausa
  **15 minutos** con ese cliente (el reloj se reinicia con cada mensaje humano;
  eran 30 hasta el 16-dic y el reinicio los volvía horas).
  El interruptor manual de la bandeja lo apaga sin límite (sin `ai_paused_at`).
  La pausa solo se vence cuando el cliente vuelve a escribir: nada la revisa
  sola. Por eso existe `owed-replies.ts`.
- `owed-replies.ts`: el bot retoma el chat que la tienda dejó a medias. Tres
  corridas al día (10 AM, 2 PM y 5 PM; crons en `vercel.json`, rutas
  `/api/cron/owed-replies{,-midday,-pm}`). Solo si: escribió una PERSONA de
  último antes (prueba positiva: `team_member_id`, `human_reply` o
  `via=admin_whatsapp_reply`; una campaña o una reseña NO cuenta), el cliente
  contestó después y nadie le respondió, y en esa tanda de mensajes suyos hay
  algo que responder — se mira la TANDA completa, no el último: "Necesito una
  de 2nda mano / Pami hijo / Gracias 🙏" es una pregunta, no una despedida.
  No responde si el último mensaje de la tienda es algo que el bot no puede
  leer (`blocksAnAnswer`: nota de voz, video, documento, ubicación o contacto;
  avisa a un asesor y el aviso nombra qué fue). Una FOTO sí la contesta, con la
  etiqueta que le dice que no sabe qué muestra y que use `[ASESOR:]` si el
  cliente pregunta por eso: alrededor de la foto suele haber conversación que
  el bot sí puede seguir. Un documento no: de una tienda de bicis es una
  cotización, justo lo que contradiría con el catálogo creyéndose seguro (en
  los 5 primeros días, los 5 documentos tuvieron respuesta del cliente, la
  tasa más alta de todos los tipos). Tampoco responde fuera de 7 AM–8 PM, ni antes de que
  venza la pausa (`TAKEOVER_EXPIRY_MINUTES` + 5), ni pasadas 23 h. Tope de 3
  por corrida. Marca el mensaje del cliente en `channel_metadata.owed_reply`
  para no responder dos veces (update condicional, sin migración). Envía con
  `sendBotReply`, el mismo del webhook, así que la foto, los ids de Telnyx y
  el reenvío de lo no entregado funcionan igual. `[CITA:]` nunca agenda desde
  un cron: avisa a un asesor. Interruptor: `owed_replies_enabled`. Log
  `[OwedReplies]`.
- `reply-guards.ts`: transcribe los audios que envía el equipo para que el bot
  los lea; si el cliente manda varios mensajes seguidos, solo responde la
  ejecución del más reciente.
- `lib/integrations/split-message.ts`: Instagram rechaza textos de más de 1.000
  caracteres (Messenger 2.000); las respuestas largas se parten en varias.
- Bandeja: `lib/inbox/conversations.ts` usa las funciones SQL
  `crm_inbox_conversations` y `crm_inbox_unread_count` (migración 007).
  `crm_inbox_conversations` no tiene ventana de tiempo y no filtra fila por
  fila: devuelve 0 filas (si `is_crm_team_member()` da falso) o exactamente
  `min(p_limit, chats)`. **Nunca devuelve "unas pocas"**, así que una lista
  corta nunca es culpa de la consulta — buscar en la pantalla, no en la base.
- **En el celular la bandeja abre en la LISTA** (desde el 18-dic). Antes
  `selectedContactId` arrancaba en el chat más reciente y, como en el celular
  la lista es `hidden md:flex` cuando hay algo seleccionado, el operador caía
  dentro de UN chat con la lista escondida tras el botón «Conversaciones». El
  18-dic eso costó una mañana: Carlos abrió en Android, cayó en el chat más
  nuevo —que tenía justo dos mensajes— y reportó que el CRM había perdido
  todos los chats menos dos. El servidor le había mandado los 500 (medido: las
  90 llamadas a la función devolvieron `content-range: 0-499/*`, cuatro de
  ellas en el minuto exacto; las peticiones del propio celular devolvieron
  `0-1/*`, o sea el hilo de dos mensajes). En pantalla ancha se sigue abriendo
  el más reciente, una sola vez tras montar (`components/inbox/InboxView.tsx`).
  Al diagnosticar «faltan chats», preguntar primero qué número gris sale bajo
  «Bandeja de Entrada»: es `conversations.length` sin filtrar.
- **Velocidad de las pantallas (26-dic).** Medido ese día: Leads tardó 4,1 s y
  Tareas 8,8 s solo en datos, con toda la base trabada por ratos (hasta 12 s,
  también en `/auth/v1/user`); lo normal es 0,2–0,8 s. La base es pequeña y
  esas trabas siguen sin causa confirmada: si continúan, mirar el tamaño del
  plan de Supabase (cuesta plata, lo decide Carlos). Lo que se cambió:
  `loading.tsx` en `(crm)` y en las secciones con páginas internas; el ícono de
  la barra del celular gira apenas se toca; las funciones corren en `pdx1`
  (`vercel.json`), la misma región de la base (us-west-2; antes `iad1`); Leads
  dibuja 30 tarjetas por columna y «Ver más», con las más nuevas arriba (y las que se mueven de
  etapa, o llegan por formulario, de primeras: `lib/leads/position.ts`); Tareas
  solo trae las completadas de los últimos 7 días; el contacto se busca
  escribiendo (`ContactPicker`), no se bajan todos (la lista se cortaba en
  1.000 y había 1.194).
  El circulito de Tareas usa `PATCH /api/tasks/<id>/done` y **no** una *server
  action*: Next las corre de a una y, al cambiar de pantalla, descarta las que
  esperan turno (se perdían tareas marcadas).
  La **Etapa** de un lead se cambia dentro de la tarjeta (en el celular no se
  puede arrastrar). Al reabrir un lead cerrado se borra `closed_at`
  (`lib/leads/stage.ts`).
- Notas de voz desde la bandeja: `components/inbox/MessageComposer.tsx` +
  `lib/inbox/voice-recording.ts`. **Desde el 17-dic graba Ogg/Opus**, que es el
  formato de las notas de voz de la propia app de WhatsApp. Chrome no sabe
  *escribir* un .ogg (`isTypeSupported("audio/ogg")` da falso; medido en el
  navegador de la tienda), pero sí sabe escribir los paquetes Opus que lleva
  dentro, en envase WebM: se graba `audio/webm;codecs=opus` y
  `lib/inbox/webm-to-ogg.ts` le cambia el envase antes de subirlo — no se
  recomprime nada, los bytes del audio pasan intactos (12 ms para 2 segundos;
  comprobado de punta a punta: una grabación real de Chrome re-envasada y
  decodificada por el propio Opus de Chrome da la misma duración y el mismo
  tono). Se graba en mono a propósito: WhatsApp acepta Ogg/Opus "mono input
  only". Firefox escribe Ogg directo y no necesita el cambio; Safari solo puede
  mp4 y queda de último (ver abajo por qué eso falla en el 305).

## WhatsApp: un solo número (desde el 11 de diciembre de 2026)

El WhatsApp de la tienda, **305 245 1204**, es el único número de cara al
cliente. Está conectado al CRM por **Telnyx con coexistencia**: la tienda sigue
usando la app WhatsApp Business en el celular (y WhatsApp Web en el PC; la app de
Windows no sirve con coexistencia) y el bot contesta en ese mismo chat.

- Entrada: `app/api/webhooks/telnyx/route.ts` → `lib/whatsapp/process-inbound.ts`
  (la misma lógica que el webhook de Meta). Lo que la tienda escribe desde la app
  llega como eco (`lib/whatsapp/process-echo.ts`) y pausa el bot
  `TAKEOVER_EXPIRY_MINUTES` (15 min), en todas las copias del contacto.
- **Archivos que la tienda manda desde el celular** (nota de voz, foto, video,
  documento, ubicación, contacto): Telnyx no manda el archivo, solo el tipo,
  así que no hay nada que transcribir ni que ver (`transcribeOutboundAudios`
  los salta solo: pide `media_url`). Arreglado el 16-dic; antes el bot leía
  el texto literal "[audio enviado desde el celular]" como si el asesor lo
  hubiera escrito y contestaba encima de lo que hubiera dicho por voz
  (medido: pasó 14 veces en los 5 primeros días, de 84 notas de voz).
  Tres piezas, una sola fuente (`lib/whatsapp/phone-media.ts`: la marca se
  escribe y se lee en un solo sitio, como `whatsapp-key-cases.ts`):
  1) `telnyx.ts` guarda el tipo (`media_type`; `media_url` sigue nulo — la
  bandeja solo dibuja la burbuja cuando están los dos, así que no cambia) y
  **el texto que acompaña a la foto** (`image.caption`; antes se botaba:
  el precio venía ahí y el bot no lo veía). Un tipo que no es archivo
  (ubicación, contacto, reacción) ya no se guarda con el cuerpo vacío: antes
  desaparecía del hilo y el cron contestaba encima.
  2) `build-ai-input.ts` cambia la marca por una etiqueta: la que ya existía
  para las notas de voz ("no conoces su contenido… usa `[ASESOR:]`") y una
  equivalente por tipo (el sticker y la reacción no llevan `[ASESOR:]`, no
  prometen nada). Si hay texto del asesor, se conserva y la etiqueta solo
  añade que fue con un archivo. Reconoce dos formas: la marca en el cuerpo
  (las 206 filas viejas, sin tipo) y la estructural «tipo sin URL», que es
  exclusiva del eco — los demás envíos salientes ponen las dos columnas o
  ninguna. Por eso NO se cuelga de `media_type` solo: las fotos que manda el
  propio bot también son salientes con `media_type = 'image'` y de esas sí
  sabe qué muestran (las pidió con `[FOTO:]`). Hay una prueba que lo cuida.
  3) `owed-replies.ts` usa `blocksAnAnswer` del mismo módulo. Vigilar:
  `select count(*) from crm_interactions where body like '%enviado desde el celular%'`.
  Menor, de antes: a una nota de voz de la bandeja que NO se entregó se le
  pone el "no le llegó" y encima la etiqueta con el `[ASESOR:]`, que sobra
  (el cliente no la oyó). Pendiente, sin daño medido.
- **Audio por Telnyx: el mp4 no llega, el Ogg/Opus sí.** Las 4 primeras notas de voz que salieron por
  el 305 (3 del 17-dic a clientes, 1 de prueba) fallaron las 4 con 40008
  ("Undeliverable", el error genérico de Telnyx). Eran `audio/mp4` (AAC), el
  mismo formato con el que salieron 60 notas por el número viejo sin un solo
  fallo, y del mismo bucket del que una PNG sí llegó por Telnyx ese mismo día.
  La diferencia es de arquitectura: Meta manda su propio robot a traer el
  archivo del enlace, mientras que **Telnyx lo descarga él y lo vuelve a subir
  a WhatsApp** — ese salto extra es donde se rompe el audio. No estaba roto
  "desde ayer": el 17-dic fue la primera vez que se mandó una nota de voz a un
  cliente del 305, así que llevaba callado desde el 11-dic.
  **El Ogg/Opus lo arregló: comprobado con tráfico real el 18-dic.** La nota
  salió a las 8:34 (`audio/ogg`, mono, 55 KB; archivo verificado byte a byte:
  `OggS` + `OpusHead` v1 1 canal, servido con `Content-Type: audio/ogg` y HTTP
  200) y **llegó**, con su burbuja de nota de voz —botón de play y rayita de
  sonido— confirmado por quien la recibió.
  **Dos trampas que costaron una hora ese día, y que van a volver:**
  1) **Tarda.** Tanto, que dimos el envío por fallido. No es instantánea como
  un texto; no concluir nada antes de un buen rato.
  2) **Telnyx NO avisa cuando un audio sí llega.** Medido: 95 minutos sin un
  solo evento — ni `message.sent` ni `message.finalized`, cero líneas en el log
  del webhook. Así que, para el audio, que no haya `channel_metadata.delivery`
  **no prueba nada en ninguna dirección**: la única forma de saber si llegó es
  preguntarle al que lo recibió. Por lo mismo la bandeja nunca podrá mostrar
  "entregado" para un audio por Telnyx. Tampoco sirve consultarlo: Telnyx no
  tiene GET de estado de mensaje, solo webhooks.
  Tampoco apareció como enviada en la app WhatsApp Business de la tienda, y
  eso **no significa que no haya salido**: con coexistencia, lo que manda el
  CRM no necesariamente se ve en la app. Esa suposición fue el error del 18-dic.
  El control que sostiene todo: **una PNG del mismo bucket, por Telnyx, el
  mismo día (17-dic 19:01) sí llegó**. La ventana de 24 h estaba abierta.
  **`voice: true` NO se manda, y ya está medido, no supuesto.** Telnyx
  documenta el campo ("true if voice message") y lo pone en su propio ejemplo,
  así que parece lo que hace falta para que salga como nota de voz en vez de
  como archivo adjunto. No hace falta: el envase Ogg/Opus solo ya da la
  burbuja. Estuvo puesto unas horas el 18-dic (commit 3a788d1, revertido)
  mientras creíamos que el audio no llegaba nunca.
  Descartado también el plan B (subir el archivo a Telnyx y mandarlo por
  `id`): su documentación menciona el `id` pero no publica el endpoint para
  subirlo — el único `/v2/whatsapp/media/{phone}/{id}` es para BAJAR media
  entrante, y el esquema del objeto de audio ni siquiera tiene `id`.
  Vigilar (sirve para los rechazos rápidos tipo mp4, no para saber si llegó):
  `select media_mime, count(*) filter (where channel_metadata ? 'delivery') as fallaron, count(*) from crm_interactions where media_type = 'audio' and direction = 'outbound' group by 1`.
- **El texto escrito junto a una nota de voz ya no se pierde.** WhatsApp no
  tiene `caption` para audio: Meta y Telnyx lo botaban, y el CRM igual lo
  guardaba, así que el asesor leía en el hilo algo que el cliente nunca
  recibió. Ahora sale como mensaje aparte, primero el texto y después el audio
  (si el texto falla no ha salido nada y reintentar es limpio), y quedan dos
  filas, como lo ve el cliente. La foto y el video siguen llevando su caption.
- **Excepción: el saludo y el mensaje de ausencia automáticos de la app.** WhatsApp
  no los marca como automáticos; `lib/whatsapp/echo-kind.ts` los reconoce así:
  conversación que empieza (nada enviado en 24 h salvo otros automáticos), sale
  8 s o menos después del PRIMER mensaje del cliente y tiene 60 caracteres o
  más. Si no aparece nada del cliente en ~7 s, la tienda escribió primero y
  pausa (log "shop wrote first"). Se guardan con
  `channel_metadata.automated = true`, no pausan el bot y el bot los ve con una
  etiqueta para no repetir el saludo (`lib/ai/build-ai-input.ts`,
  `lib/whatsapp/app-greeting.ts`). Vigilar: `select coalesce(channel_metadata->>'automated','persona'), count(*) from crm_interactions where channel_message_id like 'echo:%' group by 1`.
- Antes de enviar, el bot vuelve a mirar si sigue permitido (`replyStillWanted`):
  si una persona escribió mientras la IA pensaba, no envía.
- **Contactos repetidos: ya no puede haber** (desde el 13-dic, migraciones 008 y
  009). Antes, un cliente nuevo que mandaba dos mensajes seguidos quedaba guardado
  dos veces, e Instagram duplicaba porque Meta entrega cada evento dos veces. 009
  fusionó los 34 pares que había y creó índices únicos en `crm_contacts`:
  `crm_whatsapp_key(whatsapp_phone)`, `instagram_id` y `facebook_id`. La clave de
  WhatsApp tiene su gemela en TypeScript, `whatsappKey` en
  `lib/contacts/identity.ts`, y las dos deben dar lo mismo: los casos compartidos
  están en `lib/contacts/whatsapp-key-cases.ts` y la prueba avisa si se separan.
  Cada camino que crea un contacto (webhooks, Lead Ads, formulario web, CRM)
  atrapa el 23505: vuelve a buscar el contacto y usa el que ganó la carrera
  (`lib/contacts/ingest.ts`). Si no lo halla, avisa «Mensaje perdido»; nunca lo
  pierde en silencio. El 23503 de un contacto borrado por una fusión en medio se
  reintenta una vez.
  Fusionar: `crm_merge_contacts` (SQL; la usa el diálogo del CRM). Mueve TODAS
  las tablas hijas, que descubre por sus llaves foráneas, y guarda un respaldo
  completo en `crm_contact_merges` (con RLS y sin permisos para la API).
  `crm_contact_merged_into` redirige los enlaces viejos `/contacts/<id>`.
  Rechaza fusionar dos contactos con WhatsApp, Instagram o Facebook distintos.
  El código que mira todas las copias (`customerCopies` en `reply-guards.ts`)
  sigue ahí, pero ya no debería encontrar copias. Vigilar que no vuelvan:
  `select crm_whatsapp_key(whatsapp_phone), count(*) from crm_contacts group by 1 having count(*) > 1`
  (debe dar 0 filas). **No volver a una versión anterior al commit que trajo
  `lib/contacts/identity.ts` sin antes borrar los tres índices**
  (`crm_contacts_*_unique`): ese código no atrapa el 23505 y perdería mensajes.
- **Cada envío sale por el número con el que habla el cliente**
  (`lib/whatsapp/customer-route.ts`): si su último mensaje llegó por el 305, sale
  por Telnyx; si llegó al número viejo, por Meta. La ventana de 24 h es por
  número. Lo usan la bandeja (`lib/inbox/send-whatsapp.ts`; responde 409 si la
  ventana está cerrada), los seguimientos, la respuesta deslizando a un aviso,
  las reseñas y las campañas (las de plantilla no van a clientes del 305). Con
  contactos repetidos, seguimientos y campañas mandan uno solo por teléfono.
  Por eso `WHATSAPP_PROVIDER` no se debe poner: movería los avisos al 305.
- **Clientes que ocultan su número:** WhatsApp los manda con un código propio
  ("CO." + dígitos, el BSUID de Meta) en vez del teléfono. Se guarda tal cual en
  `whatsapp_phone` (`phone` vacío, nombre "Cliente oculto …1234" con los últimos
  4 del código, para no confundirlos entre sí) y Telnyx les contesta a ese
  código (su documentación lo admite en `to`; confirmar con el primer envío
  real). Una sola normalización (`normalizePhone` + `isWhatsAppUserId` en
  `lib/utils.ts`) y una sola búsqueda (`lib/whatsapp/contact-address.ts`) para
  entrada y ecos; también encuentra un número extranjero con o sin "+". Los que
  quedaron guardados como 16 dígitos se corrigen solos cuando el cliente vuelve
  a escribir o la tienda le contesta. Si se vuelve a una versión anterior a
  7b3ea9d (commit que trajo `contact-address.ts`), esa versión no encuentra los
  contactos "CO." y crea copias.
- Fallas de Telnyx avisan (`lib/integrations/send-failures.ts`: llave, saldo,
  perfil, destino rechazado, 305 restringido por spam de Meta (40047)…, con el
  cliente y su enlace) y `/api/health` revisa llave, saldo y perfil de Telnyx.
  El envío por Telnyx corta a los 15 s (como Meta). El freno de avisos es en
  memoria, 10 min por tipo (por tipo y cliente en los que son de un cliente).
- **Mensajes que Telnyx acepta y después no entrega** (`message.finalized` con
  error; el 14-dic, 40015 = filtro de spam PROPIO de Telnyx, y 40008 = falla
  de WhatsApp, a dos clientes nuevos de anuncio). Cada envío por Telnyx guarda
  su id en `channel_metadata.telnyx_ids` (no en `channel_message_id`, que es
  único y deduplica entrantes); las respuestas del bot y los seguimientos
  guardan además `answering` (el mensaje del cliente que contestan).
  `lib/whatsapp/delivery-failure.ts` busca la fila (última hora; durante 18 s,
  porque el aviso puede llegar antes de que se guarde: la respuesta del bot se
  guarda después de enviar la foto, que puede tardar 15 s) y anota la
  falla bajo su propio id de Telnyx en `channel_metadata.delivery` (texto y
  foto por separado; un reenvío lleva `resend_of`, el original `resent`). La
  escritura es atómica con las funciones SQL de la migración 010
  (`crm_claim_delivery_failure`, `crm_record_delivery_resend`; **aplicarla
  antes de publicar**: sin ella cada falla solo avisa y nada se reenvía). Un id
  ya anotado no se vuelve a procesar (Telnyx repite avisos y `message.sent` y
  `message.finalized` pueden traer la misma falla). La bandeja muestra en rojo
  lo que no llegó (gris si se reenvió) y el bot lo lee como "NO le llegó al
  cliente". Los temporales (40005, 40006, 40008, 40014) de mensajes del bot se
  reenvían UNA vez tras ~15 s (17 s la foto; menos si a la función le queda
  poco tiempo, y por debajo de 8 s no se reenvía y se avisa) si nadie más
  escribió, la ventana sigue abierta y, si es un seguimiento, el contacto no
  está en `do_not_contact` y los seguimientos siguen encendidos. Si el cliente
  volvió a escribir se deja al bot solo si escribió DESPUÉS de anotarse la
  falla y el bot puede contestarle; si no, se avisa. Seguimientos a un
  `do_not_contact` o con el interruptor apagado: solo se anotan (una respuesta
  a un `do_not_contact` que escribió sí se reenvía o avisa: "no contactar"
  frena solo lo que el bot escribe primero).
  Lo demás avisa por cliente y por parte (push + WhatsApp), con dos frenos: la
  foto no avisa si el texto de la misma respuesta ya falló con un código que no
  se reenvía (ese aviso ya nombra al cliente), y desde el 4.º cliente en 10 min
  sale un solo aviso "(varios clientes)" que manda a la bandeja, y nada más
  hasta que pasen los 10 min (cuenta clientes, no avisos; en memoria, por
  instancia). Lo que no queda en rojo en la bandeja (no se encontró el
  mensaje, o no se pudo anotar) no pasa por ese freno. Si el tope propio de
  `notify-admin.ts` (5 por tipo en 10 min) retiene un aviso, sale el
  "(varios clientes)" en su lugar: ninguna falla se calla. El webhook responde
  200 al instante (Telnyx espera hasta 10 s y repite enseguida, sin pausa) y
  sigue con `waitUntil` dentro de `maxDuration` (60 s). El 40015 nunca se
  reenvía; si se repite, pedirle a soporte de Telnyx que revise su filtro.
  Vigilar: `select e.value->>'code', count(*) from crm_interactions,
  jsonb_each(channel_metadata->'delivery') e where channel_metadata ?
  'delivery' group by 1`.
- **Nombre del cliente del 305** (`lib/whatsapp/profile-name.ts`, 26-dic):
  `message.received` no lo trae; viene en `whatsapp.messages`, la copia que
  Telnyx manda por cuenta (sin documentar). Solo llena un nombre que falta (el
  número, o «Cliente oculto …»), nunca reemplaza uno escrito, y cambia también
  los títulos de leads y tareas que terminaban en el número. Los de antes se
  llenan cuando el cliente vuelve a escribir: no hay de dónde sacarlos antes.
  Log `[Telnyx] Profile name:`.
- TEMPORAL: `lib/integrations/telnyx-capture.ts` guarda solo los campos de
  identidad de algunos eventos (en `channel_metadata.telnyx_capture` y en
  `crm_app_settings.debug_telnyx_whatsapp_messages`) para arreglar los clientes
  sin número ni nombre. Se borra, con esas filas, cuando ese arreglo salga.
- Envío: `lib/integrations/telnyx.ts`. Como el número no es de Telnyx, cada envío
  lleva `TELNYX_MESSAGING_PROFILE_ID` (sin él Telnyx responde 10004 "Invalid
  source number"). Variables en Vercel: `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`,
  `TELNYX_WHATSAPP_NUMBER`, `TELNYX_MESSAGING_PROFILE_ID`. `WHATSAPP_PROVIDER`
  no está puesto (ver arriba por qué).
- En Telnyx: perfil de mensajería "Veloce CRM WhatsApp" asignado al número y
  webhook de la cuenta de WhatsApp apuntando a `/api/webhooks/telnyx`.
- El número viejo del bot (Meta Cloud API directo) sigue vivo solo para quien
  escriba desde enlaces viejos, y es el que **envía los avisos** a los operadores.
- Avisos: solo al número de `ADMIN_ALERT_PHONE` (`admin_alert_phones` en la base
  quedó vacío). No volver a poner el 305 como destino de avisos.
- Números propios en `crm_app_settings.own_whatsapp_numbers` (+
  `TELNYX_WHATSAPP_NUMBER`): lo que llegue de ellos se ignora (`isOwnPhone` en
  `lib/ai/operators.ts`). Existe porque los avisos que caían en el 305 se
  volvían "clientes" y el bot les contestaba: riesgo de ciclo entre números.
- Facebook: el 305 es el WhatsApp principal de la página; Instagram también
  muestra el 305. La web `bicicletasveloce.com` y la página `/veloce` usan el 305.
- Los anuncios de clic a WhatsApp activos no guardan número propio: usan el
  principal de la página.

## Pendientes, en orden

1. **Seguridad (lo hace Carlos, guiado):** rotar la llave de servicio de
   Supabase — estuvo escrita en `scripts/setup-db.mjs` (ya borrado, pero sigue en
   el historial de git). Orden seguro: generar la nueva sin revocar la vieja →
   actualizar variables en Vercel de `veloce-crm` y `veloce-cycling` (revisar
   también taller y contable) → redesplegar y probar → revocar la vieja. Después,
   volver privado el repositorio en GitHub.
   **Hecho el 18-dic con ese mismo orden: la llave de OpenAI** (Whisper), que
   había quedado escrita en texto plano en el PC de Carlos. Nueva llave con
   límite estricto de 10 USD/mes, puesta en Vercel, probada con una nota de voz
   real (el bot entendió y contestó el precio) y la vieja revocada. Falta la de
   servicio de Supabase, que es la de arriba y la más delicada.
2. **Número único, cabos sueltos:** confirmar con tráfico que los clientes con
   número oculto también reciben su nombre (`profile-name.ts`) y entonces borrar
   la captura temporal;
   confirmar con tráfico que llegan las respuestas a clientes con número oculto;
   los avisos a operadores salen por el número viejo y no llegan si su ventana de
   24 h está cerrada (falta plantilla de Meta o notificaciones del CRM; hasta el
   13-dic `lib/push/send.ts` borraba toda suscripción de Chrome
   `fcm.googleapis.com/fcm/send/…` creyéndola vieja, así que se activaban y se
   perdían con el primer aviso; ya no. Revisar `select count(*) from
   crm_push_subscriptions`); confirmar que los clientes de los anuncios de reels entran
   por el 305; verificar con tráfico la respuesta deslizando a un aviso bajo
   Telnyx. Menores, vistos en la revisión del 13-dic: los avisos de canal roto
   de Telnyx se repiten cada 10 min mientras dure la caída; no se ha visto aún qué trae
   `errors[0].meta` en un 40008 (el error de Meta; se guarda tal cual en
   `delivery.<id>.meta`); la bandeja muestra el "No entregado" al refrescar
   (≤30 s), no al instante; un envío que Telnyx entrega pero responde después de
   15 s queda como fallido; si la tienda escribe
   primero un texto largo y el cliente contesta en menos de ~7 s, la pausa
   llega ~27 s tarde y el bot puede contestar encima.
   Instagram: Meta entrega cada mensaje DOS veces (desde mediados de octubre,
   todos). Ya no duplica contactos ni respuestas, pero fotos y audios se
   procesan dos veces (costo doble de transcripción). Revisar en el panel de
   Meta si la app quedó suscrita dos veces al webhook de Instagram.
   Menor, ya existía: `is_crm_team_member()` no fija su `search_path`; las
   funciones nuevas sí (`public, pg_temp`).
   Vistos el 16-dic y sin arreglar, misma familia que las notas de voz (cero
   filas hoy, solo teóricos): el cuerpo de una campaña de plantilla
   (`[Plantilla: <nombre>]`, `app/api/campaigns/[id]/send/route.ts`) le llega
   al bot como texto literal, igual que le llegaba la marca del celular; y si
   un operador contesta un aviso `[ASESOR:]` con una NOTA DE VOZ,
   `lib/ai/escalation.ts` solo guarda texto, así que no se guarda nada.
   **Pruebas con reloj:** `shouldAIReply` mide la pausa contra el reloj del
   sistema (como debe ser), así que una prueba que escriba `ai_paused_at`
   derivado de un `NOW` fijo solo pasa a esa hora del día. Pasó en
   `owed-replies.test.ts` (arreglado el 16-dic con `reallyAgo`); al escribir
   una prueba de pausa, usar `Date.now()`.
   Revisiones completas: carpeta de notas compartidas de las sesiones
   (`revision-ronda2-2026-12-13.md`).
3. **Sesión caída: la bandeja se congela sin avisar** (visto el 18-dic, sin
   arreglar). `middleware.ts` contesta una petición sin sesión con
   `NextResponse.redirect` (307); un POST de *server action* sigue ese 307 con
   método y cuerpo, aterriza en `/login`, cuyo bundle no tiene esa acción, y
   Next reenvía el POST con el cuerpo en streaming — undici no puede repetir un
   cuerpo así tras otro redirect y el reenvío falla: eso es el
   `failed to forward action response [TypeError: fetch failed]` del log. Para
   el operador no se ve nada: el `catch` de `resync` conserva la lista anterior
   y la pastilla sigue diciendo «En vivo», así que puede estar leyendo una
   lista vieja creyéndola al día. Arreglo propuesto: que el middleware conteste
   401 a un POST de acción (ya lo hace para `isApi`) y que la pastilla muestre
   el fallo. Pasó en el celular de Carlos el 18-dic a las 12:09 UTC (3 POST
   fallidos). Aparte: un `POST /login` cada minuto, clavado en el segundo
   :26.8–:27.2, contra `veloce-crm-ten.vercel.app` — es un repetidor externo y
   sin cookies de una acción capturada (medido: 50 minutos seguidos sin una
   sola petición a `/auth/v1/*`, y la cadencia aguantó dos cambios de
   despliegue). Nunca llega a verificar una contraseña: es ruido en el log, no
   un riesgo. Se quita dejando de exponer ese alias de Vercel.
4. **Estabilidad, parte delicada:** guardar el mensaje entrante antes de
   transcribir/analizar y responder 500 si no se guardó; evitar citas dobles en la agenda (hoy se revisa y
   luego se inserta); pasar el bucket `crm-media` a privado con URLs firmadas;
   registrar el estado de entrega de los mensajes salientes por el número viejo
   (Meta: no se guarda el id ni los fallos asíncronos; los de Telnyx sí, ver
   arriba). Leads: falta un índice único de un lead abierto por contacto
   (`crm_leads(contact_id)` donde el estado no es won/lost); hoy 2 contactos
   tienen varios leads abiertos (uno con 3; vienen de copias fusionadas) y
   unirlos cambia datos (preguntar a Carlos). Hasta
   entonces dos corridas del cron a la vez pueden duplicar un lead.
5. **Velocidad, lo que falta:** doble verificación de sesión en `middleware.ts` y
   `app/(crm)/layout.tsx`; imágenes sin optimizar; listas de leads sin límite.
6. **Next.js:** 14.2.35 es el último 14 y sigue con avisos de seguridad; pasar a
   una versión mayor es una etapa aparte.
7. **Limpieza:** unificar los tres webhooks y las tres rutas de envío (lógica
   copiada tres veces; hacerlo con pruebas de ruta primero); volcar el esquema
   real a migraciones (14 tablas no tienen migración) y generar tipos; borrar
   código muerto (`date-fns`, barrels sin uso, exports sin uso); 19 errores de
   lint y `eslint.ignoreDuringBuilds`; CI mínimo (lint, tsc, test); `.env.example`;
   tres pantallas de configuración que dicen "guardado" sin guardar; teléfono del
   operador repetido como valor por defecto en varios archivos.
8. **Dudas abiertas para Carlos:** financiación (aún no tiene).

## Sin verificar con tráfico real

La nota de voz desde la bandeja al 305 **ya está comprobada** (18-dic: salió,
llegó y se ve como nota de voz). Lo que queda de esa familia: cuánto tarda
exactamente, y la transcripción de esos audios.

Caché del prompt; reconocimiento de reels compartidos; reserva de citas por el
bot; respuesta a un aviso desde otro número.
