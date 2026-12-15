-- Tests for supabase/migrations/010_delivery_failures.sql: claiming a failed
-- Telnyx send (crm_claim_delivery_failure), recording its resend
-- (crm_record_delivery_resend), and who may call them.
--
-- Everything runs in ONE transaction that ends in ROLLBACK: the synthetic
-- contact and messages it creates never persist, and no existing row is
-- touched or locked.
--
--   With 010 applied:  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/delivery_failures.sql
--   Before 010 is applied: paste the whole migration right after BEGIN.
--
-- Not covered here (it needs two sessions): two claims of the same row at the
-- same time. Each function is a single UPDATE that builds the new value from
-- the row it updates, so under READ COMMITTED the second waits for the first
-- and is applied on top of it (see the migration's header).
--
-- A failure stops at the first broken case with 'FAILED: <case>'. Success
-- ends with the notice 'delivery_failures: all tests passed' and the
-- ROLLBACK. Ids and texts are made up.

begin;

set local lock_timeout = '5s';

create function pg_temp.check(p_ok boolean, p_what text) returns void
language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'FAILED: %', p_what;
  end if;
end;
$$;

do $$
declare
  c uuid;
  r uuid;
  v jsonb;
begin
  insert into crm_contacts (first_name) values ('Prueba entrega') returning id into c;
  insert into crm_interactions (contact_id, type, direction, body, media_url, channel_metadata)
  values (c, 'whatsapp_message', 'outbound', 'Texto de prueba', 'https://example.test/foto.jpg',
          '{"ai_generated": true, "answering": "wamid.test", "provider": "telnyx",
            "telnyx_ids": ["tx-text", "tx-photo"], "telnyx_photo_id": "tx-photo"}')
  returning id into r;

  -- 1. The text's failure is claimed; the rest of channel_metadata stays.
  v := public.crm_claim_delivery_failure(r, 'tx-text', '{"part": "message", "code": "40008"}');
  perform pg_temp.check(v -> 'delivery' -> 'tx-text' ->> 'code' = '40008', '1: text claimed');
  perform pg_temp.check(v ->> 'answering' = 'wamid.test', '1: other keys kept');
  perform pg_temp.check(v -> 'telnyx_ids' = '["tx-text", "tx-photo"]', '1: ids kept');

  -- 2. The photo's failure, right after: both parts are there.
  v := public.crm_claim_delivery_failure(r, 'tx-photo', '{"part": "photo", "code": "40008"}');
  perform pg_temp.check(v -> 'delivery' ? 'tx-text' and v -> 'delivery' ? 'tx-photo', '2: both parts');

  -- 3. The same id again (Telnyx repeating its report): nothing written.
  v := public.crm_claim_delivery_failure(r, 'tx-text', '{"part": "message", "code": "40015"}');
  perform pg_temp.check(v is null, '3: second claim of an id returns NULL');
  select channel_metadata into v from crm_interactions where id = r;
  perform pg_temp.check(v -> 'delivery' -> 'tx-text' ->> 'code' = '40008', '3: first report kept');

  -- 4. Bad input or no row: NULL, nothing written.
  perform pg_temp.check(public.crm_claim_delivery_failure(r, '', '{"part": "message"}') is null, '4: blank id');
  perform pg_temp.check(public.crm_claim_delivery_failure(r, 'tx-x', '"text"') is null, '4: entry not an object');
  perform pg_temp.check(
    public.crm_claim_delivery_failure(gen_random_uuid(), 'tx-x', '{"part": "message"}') is null,
    '4: no such row');

  -- 5. The text is resent: marked once, its new id added, the photo untouched.
  v := public.crm_record_delivery_resend(r, 'tx-text', '{"at": "2026-12-14T00:00:20Z", "telnyx_id": "tx-resend"}');
  perform pg_temp.check(v -> 'delivery' -> 'tx-text' -> 'resent' ->> 'telnyx_id' = 'tx-resend', '5: resent marked');
  perform pg_temp.check(v -> 'telnyx_ids' = '["tx-text", "tx-photo", "tx-resend"]', '5: new id added');
  perform pg_temp.check(v -> 'delivery' -> 'tx-photo' ->> 'part' = 'photo', '5: photo entry kept');
  perform pg_temp.check(
    public.crm_record_delivery_resend(r, 'tx-text', '{"at": "x", "telnyx_id": "tx-other"}') is null,
    '5: a failure is resent once');
  perform pg_temp.check(
    public.crm_record_delivery_resend(r, 'tx-unknown', '{"at": "x", "telnyx_id": "tx-other"}') is null,
    '5: only a recorded failure');

  -- 6. The resend's own failure is a new id: it can be claimed.
  v := public.crm_claim_delivery_failure(r, 'tx-resend', '{"part": "message", "resend_of": "tx-text"}');
  perform pg_temp.check(v -> 'delivery' -> 'tx-resend' ->> 'resend_of' = 'tx-text', '6: resend failure claimed');

  -- 7. A row whose channel_metadata is NULL.
  insert into crm_interactions (contact_id, type, direction, body)
  values (c, 'whatsapp_message', 'outbound', 'Otro') returning id into r;
  v := public.crm_claim_delivery_failure(r, 'tx-n', '{"part": "message"}');
  perform pg_temp.check(v = '{"delivery": {"tx-n": {"part": "message"}}}', '7: NULL metadata');

  -- 8. Who may call them: not anon, not a signed-in user; only service_role.
  begin
    set local role anon;
    perform public.crm_claim_delivery_failure(r, 'tx-anon', '{"part": "message"}');
    raise exception 'FAILED: 8: anon claimed';
  exception when insufficient_privilege then
    null;
  end;
  begin
    set local role authenticated;
    perform public.crm_record_delivery_resend(r, 'tx-n', '{"at": "x"}');
    raise exception 'FAILED: 8: authenticated recorded a resend';
  exception when insufficient_privilege then
    null;
  end;
  perform pg_temp.check(current_user = session_user, '8: role restored');
  perform pg_temp.check(
    has_function_privilege('service_role', 'public.crm_claim_delivery_failure(uuid, text, jsonb)', 'execute')
    and has_function_privilege('service_role', 'public.crm_record_delivery_resend(uuid, text, jsonb)', 'execute'),
    '8: service_role may execute');
  perform pg_temp.check(
    not has_function_privilege('anon', 'public.crm_claim_delivery_failure(uuid, text, jsonb)', 'execute')
    and not has_function_privilege('authenticated', 'public.crm_record_delivery_resend(uuid, text, jsonb)', 'execute'),
    '8: anon and authenticated may not');

  raise notice 'delivery_failures: all tests passed';
end;
$$;

rollback;
