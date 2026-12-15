-- Undelivered WhatsApp messages (Telnyx, the shop's 305): the state of each
-- send, recorded on its crm_interactions row by lib/whatsapp/delivery-failure.ts
-- (the shape is described in lib/whatsapp/delivery-status.ts).
--
-- Purely additive: two new functions. No table, column, index or row
-- changes. Apply it BEFORE publishing the code that calls them: without it
-- no failure is marked or resent, and every report (Telnyx may send two per
-- failure) alerts a person.
--
-- Tests: supabase/tests/delivery_failures.sql (synthetic rows, ends in
-- ROLLBACK).
--
-- Why functions: one bot reply can carry two sends (the text and the product
-- photo), and a short WhatsApp outage fails both. Their two reports arrive at
-- the same time, each in its own webhook run. A read-modify-write of
-- channel_metadata through the API loses one of them: the second write is
-- built from a copy that does not have the first. Here each change is ONE
-- UPDATE that builds the new value from the row as it is when the update
-- runs. Under READ COMMITTED a concurrent update of the same row waits for
-- the first to commit, re-reads the row, re-checks its WHERE and builds its
-- value on top of the first one's. So:
--   * two reports with different Telnyx ids both get recorded;
--   * two reports with the same id: exactly one claims it, the other gets
--     NULL and does nothing (Telnyx may deliver a webhook twice, and both
--     message.sent and message.finalized can carry the failure).
--
-- channel_metadata.delivery, keyed by Telnyx's message id:
--   { "<telnyx id>": { part: "message"|"photo", code, title, detail, meta?,
--                      at, resend_of?: "<telnyx id>",
--                      resent?: { at, telnyx_id? } } }
-- An id, once in there, is never claimed again; nothing removes it.
--
-- Security: SECURITY INVOKER, so they run with the caller's rights and RLS.
-- Only service_role (the webhook) may execute them: in schema public,
-- pg_default_acl gives anon and authenticated EXECUTE on new functions, so
-- that is revoked here, together with PUBLIC.

-- ---------------------------------------------------------------------------
-- 1. Claim a failed send: add delivery.<p_telnyx_id> = p_entry to the row,
--    only if that id is not there yet. Returns the row's channel_metadata
--    after the claim (with whatever other parts were already recorded), or
--    NULL when nothing was written: the id was already recorded, the row
--    does not exist, p_telnyx_id is blank or p_entry is not an object.
--    A channel_metadata (or a delivery) that is not a JSON object is treated
--    as empty.
-- ---------------------------------------------------------------------------
create or replace function public.crm_claim_delivery_failure(
  p_interaction_id uuid,
  p_telnyx_id text,
  p_entry jsonb
)
returns jsonb
language sql
volatile
security invoker
set search_path = public, pg_temp
as $$
  update crm_interactions i
     set channel_metadata =
           case when jsonb_typeof(i.channel_metadata) = 'object'
                then i.channel_metadata else '{}'::jsonb end
           || jsonb_build_object(
                'delivery',
                case when jsonb_typeof(i.channel_metadata -> 'delivery') = 'object'
                     then i.channel_metadata -> 'delivery' else '{}'::jsonb end
                || jsonb_build_object(p_telnyx_id, p_entry))
   where i.id = p_interaction_id
     and coalesce(p_telnyx_id, '') <> ''
     and jsonb_typeof(p_entry) = 'object'
     and not coalesce(
           jsonb_typeof(i.channel_metadata -> 'delivery') = 'object'
           and (i.channel_metadata -> 'delivery') ? p_telnyx_id,
           false)
  returning i.channel_metadata
$$;

comment on function public.crm_claim_delivery_failure(uuid, text, jsonb) is
  'Records a failed Telnyx send on its crm_interactions row (channel_metadata.delivery[telnyx id]) unless that id is already recorded. Returns the new channel_metadata, or NULL if nothing was written. Atomic: concurrent claims of other ids merge, a second claim of the same id loses. Used by lib/whatsapp/delivery-failure.ts.';

revoke all on function public.crm_claim_delivery_failure(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.crm_claim_delivery_failure(uuid, text, jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- 2. A recorded failure was resent: set delivery.<p_telnyx_id>.resent =
--    p_resent ({at, telnyx_id?}) and add the resend's Telnyx id
--    (p_resent.telnyx_id) to telnyx_ids, so a failure of the resend finds the
--    row too. Only once per failure, and only on a recorded one. The other
--    entries and keys of channel_metadata are left as they are at that moment.
--    Returns the new channel_metadata, or NULL when nothing was written.
-- ---------------------------------------------------------------------------
create or replace function public.crm_record_delivery_resend(
  p_interaction_id uuid,
  p_telnyx_id text,
  p_resent jsonb
)
returns jsonb
language sql
volatile
security invoker
set search_path = public, pg_temp
as $$
  update crm_interactions i
     set channel_metadata =
           i.channel_metadata
           || jsonb_build_object(
                'delivery',
                (i.channel_metadata -> 'delivery')
                || jsonb_build_object(
                     p_telnyx_id,
                     (i.channel_metadata -> 'delivery' -> p_telnyx_id)
                     || jsonb_build_object('resent', p_resent)))
           || case
                when coalesce(p_resent ->> 'telnyx_id', '') = '' then '{}'::jsonb
                when coalesce(jsonb_typeof(i.channel_metadata -> 'telnyx_ids'), '') <> 'array'
                  then jsonb_build_object('telnyx_ids', jsonb_build_array(p_resent ->> 'telnyx_id'))
                when (i.channel_metadata -> 'telnyx_ids') ? (p_resent ->> 'telnyx_id')
                  then '{}'::jsonb
                else jsonb_build_object(
                       'telnyx_ids',
                       (i.channel_metadata -> 'telnyx_ids') || to_jsonb(p_resent ->> 'telnyx_id'))
              end
   where i.id = p_interaction_id
     and jsonb_typeof(p_resent) = 'object'
     and jsonb_typeof(i.channel_metadata -> 'delivery' -> p_telnyx_id) = 'object'
     and not ((i.channel_metadata -> 'delivery' -> p_telnyx_id) ? 'resent')
  returning i.channel_metadata
$$;

comment on function public.crm_record_delivery_resend(uuid, text, jsonb) is
  'Marks a recorded failed Telnyx send as resent (channel_metadata.delivery[telnyx id].resent) and adds the resend''s id to telnyx_ids, in one atomic update. Once per failure. Returns the new channel_metadata, or NULL if nothing was written. Used by lib/whatsapp/delivery-failure.ts.';

revoke all on function public.crm_record_delivery_resend(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.crm_record_delivery_resend(uuid, text, jsonb) to service_role;
