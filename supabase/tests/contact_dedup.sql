-- Tests for supabase/migrations/008_contact_dedup.sql: the WhatsApp key, the
-- invented-name check, the updated_at triggers, the merge (crm_merge_contacts)
-- with its log and its refusals, and who may call it.
--
-- Everything runs in ONE transaction that ends in ROLLBACK: the synthetic
-- contacts, leads, deals, tags and campaigns it creates never persist, and no
-- existing row is touched. Safe on production: it locks only rows it creates,
-- except the last test, which adds an index and a foreign key on crm_leads
-- (and a scratch table) and so holds new leads back for the few milliseconds
-- until the ROLLBACK.
--
--   With 008 applied:  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/contact_dedup.sql
--   Before 008 is applied: paste the whole migration right after BEGIN.
--
-- A failure stops at the first broken case with 'FAILED: <case>'. Success
-- ends with the notice 'contact_dedup: all tests passed' and the ROLLBACK.
-- Phone numbers, ids and names are made up.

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

-- ---------------------------------------------------------------------------
-- 1. crm_whatsapp_key. The rows between the markers are the same table as
--    lib/contacts/whatsapp-key-cases.ts (its test compares them), which the
--    TypeScript twin whatsappKey() is tested against.
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
  v_got text;
  v_n int := 0;
begin
  for r in
    select * from (values
      -- whatsapp-key-cases:start
      ('+573001112233', '573001112233'),
      ('573001112233', '573001112233'),
      ('3001112233', '573001112233'),
      ('+57 300 111 2233', '573001112233'),
      ('(300) 111-2233', '573001112233'),
      (' +57-300-111-2233 ', '573001112233'),
      ('5215512345678', '5215512345678'),
      ('+5215512345678', '5215512345678'),
      ('+1 305 555 0100', '13055550100'),
      ('6041234567', '6041234567'),
      ('30011122334', '30011122334'),
      ('300111223', '300111223'),
      ('CO.3312345678904523', '3312345678904523'),
      ('3312345678904523', '3312345678904523'),
      (' CO.3312345678904523 ', '3312345678904523'),
      ('US.ENT.11815799212886844830', '11815799212886844830'),
      ('co.3312345678904523', '3312345678904523'),
      ('CO.ENT.AB12', 'CO.ENT.AB12'),
      ('CO.XY12', 'CO.XY12'),
      ('CO.ab12', 'CO.ab12'),
      ('CO.3000000008', 'CO.3000000008'),
      ('CO.123456789012345', 'CO.123456789012345'),
      ('+57 ３００ 000 0008', '570000008'),
      ('３００１１１２２３３', null),
      ('٣٠٠١١١٢٢٣٣', null),
      (null, null),
      ('', null),
      ('   ', null),
      ('+', null),
      ('CO.', null),
      ('sin número', null),
      ('--', null)
      -- whatsapp-key-cases:end
    ) as t(input, expected)
  loop
    v_got := public.crm_whatsapp_key(r.input::text);
    perform pg_temp.check(v_got is not distinct from r.expected::text,
      format('crm_whatsapp_key(%s) = %s, expected %s',
             quote_nullable(r.input), quote_nullable(v_got), quote_nullable(r.expected)));
    v_n := v_n + 1;
  end loop;
  perform pg_temp.check(v_n = 32, format('key cases: %s ran, expected 32', v_n));
end;
$$;

-- The same key behind a unique index (as 009 builds it): distinct customers
-- coexist, a second form of one address is refused.
create temp table t_keys (address text);
create unique index t_keys_key on t_keys (public.crm_whatsapp_key(address))
  where public.crm_whatsapp_key(address) is not null;

do $$
declare
  v_dup text;
begin
  insert into t_keys values
    ('+573000000008'), ('CO.3000000008'), ('CO.ENT.AB12'), ('CO.XY12'), ('CO.ab12'),
    ('CO.AB12'), ('CO.3312345678904523'), ('5215512345678'), (''), (null), ('CO.');
  foreach v_dup in array array['573000000008', '3000000008', '3312345678904523',
                               'US.3312345678904523', '+5215512345678', ' CO.XY12'] loop
    begin
      insert into t_keys values (v_dup);
      perform pg_temp.check(false, format('index accepted a second form: %s', v_dup));
    exception when unique_violation then
      null;
    end;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. crm_is_placeholder_name.
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in
    select * from (values
      ('Instagram', 'User 123456', true),
      ('Facebook', 'User 654321', true),
      ('Facebook', 'Lead', true),
      ('Cliente', 'oculto …4523', true),
      ('Usuario', '', true),
      ('Instagram', '', true),
      ('+573000000001', '', true),
      ('3312345678904523', '', true),
      ('', 'Pérez', true),
      (null, null, true),
      ('Juan', 'Pérez', false),
      ('Juan', 'Lead', false),
      ('Facebook', 'Pérez', false),
      ('Ana', '', false)
    ) as t(f, l, expected)
  loop
    perform pg_temp.check(
      public.crm_is_placeholder_name(r.f::text, r.l::text) = r.expected,
      format('crm_is_placeholder_name(%s, %s) should be %s',
             quote_nullable(r.f), quote_nullable(r.l), r.expected));
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. updated_at triggers: now() as always, the old date while crm.merging is on.
-- ---------------------------------------------------------------------------
create temp table t_ts_a (id int, updated_at timestamptz);
create trigger t_ts_a_upd before update on t_ts_a
  for each row execute function public.crm_update_timestamp();
create temp table t_ts_b (id int, updated_at timestamptz);
create trigger t_ts_b_upd before update on t_ts_b
  for each row execute function public.set_updated_at();

do $$
declare
  v_old constant timestamptz := '2026-01-15 10:00:00-05';
begin
  insert into t_ts_a values (1, v_old);
  insert into t_ts_b values (1, v_old);
  update t_ts_a set id = 1;
  update t_ts_b set id = 1;
  perform pg_temp.check((select updated_at from t_ts_a) = now(), 'crm_update_timestamp sets now()');
  perform pg_temp.check((select updated_at from t_ts_b) = now(), 'set_updated_at sets now()');

  update t_ts_a set updated_at = v_old;  -- the trigger overrides a given date
  perform pg_temp.check((select updated_at from t_ts_a) = now(), 'crm_update_timestamp ignores a given date');

  delete from t_ts_a;
  delete from t_ts_b;
  insert into t_ts_a values (1, v_old);
  insert into t_ts_b values (1, v_old);
  perform set_config('crm.merging', 'on', true);
  update t_ts_a set id = 3;
  update t_ts_b set id = 3;
  perform pg_temp.check((select updated_at from t_ts_a) = v_old, 'merging: crm_update_timestamp keeps the old date');
  perform pg_temp.check((select updated_at from t_ts_b) = v_old, 'merging: set_updated_at keeps the old date');
  perform set_config('crm.merging', 'off', true);
  update t_ts_a set id = 4;
  perform pg_temp.check((select updated_at from t_ts_a) = now(), 'after merging: now() again');
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. A full merge: every child row moves, conflicts are dropped and logged
--    as they were, fields merge, dates of moved rows survive.
-- ---------------------------------------------------------------------------
do $$
declare
  v_old constant timestamptz := '2026-01-15 10:00:00-05';
  k uuid;
  d uuid;
  v_tag_shared uuid;
  v_tag_dup uuid;
  v_camp uuid;
  v_camp_aud uuid;
  v_lead_k uuid;
  v_lead_repeat uuid;
  v_lead_ref uuid;
  v_deal uuid;
  v_res jsonb;
  c crm_contacts%rowtype;
  m crm_contact_merges%rowtype;
begin
  -- Keeper: an invented name, the address without "+", read up to 10:05.
  insert into crm_contacts (first_name, last_name, whatsapp_phone, phone, source,
                            interests, inbox_read_at, created_at, updated_at)
  values ('Cliente', 'oculto …0001', '573000000001', '573000000001', 'whatsapp',
          array['ruta'], '2026-03-01 10:05:00-05', '2026-01-01 00:00:00-05', v_old)
  returning id into k;
  -- Duplicate: the real name, the "+" form, do-not-contact, bot off by hand,
  -- a message nobody opened.
  insert into crm_contacts (first_name, last_name, whatsapp_phone, phone, email, source,
                            status, ai_enabled, ai_paused_at, interests, inbox_read_at, created_at)
  values ('Ana', 'Prueba', '+573000000001', '+573000000001', 'ana.prueba@example.com', 'whatsapp',
          'do_not_contact', false, null, array['ruta', 'gravel'], null, '2026-02-01 00:00:00-05')
  returning id into d;

  insert into crm_tags (name) values ('test-dedup-' || gen_random_uuid()) returning id into v_tag_shared;
  insert into crm_tags (name) values ('test-dedup-' || gen_random_uuid()) returning id into v_tag_dup;
  insert into crm_contact_tags (contact_id, tag_id) values (k, v_tag_shared), (d, v_tag_shared), (d, v_tag_dup);

  insert into crm_campaigns (name) values ('test-dedup') returning id into v_camp;
  insert into crm_campaign_recipients (campaign_id, contact_id) values (v_camp, k), (v_camp, d);
  insert into crm_campaigns (name, audience, total_recipients)
  values ('test-dedup-audience',
          jsonb_build_object('contact_ids', jsonb_build_array(d::text, k::text, d::text)), 3)
  returning id into v_camp_aud;

  insert into crm_leads (contact_id, title, status, created_at)
  values (k, 'Lead keeper', 'new', '2026-02-01 10:00:00-05') returning id into v_lead_k;
  insert into crm_leads (contact_id, title, status, created_at, updated_at)
  values (d, 'Lead repetido', 'new', '2026-02-01 10:05:00-05', v_old) returning id into v_lead_repeat;
  insert into crm_leads (contact_id, title, status, created_at)
  values (d, 'Lead con mensajes', 'new', '2026-02-01 10:06:00-05') returning id into v_lead_ref;

  insert into crm_deals (contact_id, title, stage, created_at, updated_at)
  values (d, 'Venta vieja', 'closed_won', v_old, v_old) returning id into v_deal;

  insert into crm_interactions (contact_id, type, direction, occurred_at)
  values (k, 'whatsapp_message', 'inbound', '2026-03-01 10:00:00-05');
  insert into crm_interactions (contact_id, type, direction, occurred_at, lead_id)
  values (d, 'whatsapp_message', 'inbound', '2026-03-01 10:03:00-05', v_lead_ref),
         (d, 'whatsapp_message', 'outbound', '2026-03-01 10:04:00-05', null);

  v_res := public.crm_merge_contacts(k, d, 'test');

  perform pg_temp.check(v_res ->> 'keeper_id' = k::text and v_res ->> 'removed_id' = d::text, 'A: summary ids');
  perform pg_temp.check(not exists (select 1 from crm_contacts where id = d), 'A: duplicate deleted');
  perform pg_temp.check(current_setting('crm.merging', true) = 'off', 'A: crm.merging off after the merge');

  select * into c from crm_contacts where id = k;
  perform pg_temp.check(c.first_name = 'Ana' and c.last_name = 'Prueba', 'A: real name replaces the invented one');
  perform pg_temp.check(c.whatsapp_phone = '+573000000001', 'A: "+57" form of the same WhatsApp kept');
  perform pg_temp.check(c.phone = '573000000001', 'A: keeper''s phone kept');
  perform pg_temp.check(c.email = 'ana.prueba@example.com', 'A: empty email filled');
  perform pg_temp.check(c.status = 'do_not_contact', 'A: do_not_contact survives');
  perform pg_temp.check(c.ai_enabled = false and c.ai_paused_at is null, 'A: bot off by hand survives');
  perform pg_temp.check(c.interests = array['ruta', 'gravel'], 'A: interests united in order');
  perform pg_temp.check(c.created_at = '2026-01-01 00:00:00-05', 'A: oldest created_at');
  perform pg_temp.check(c.updated_at = now(), 'A: keeper updated_at is now()');
  perform pg_temp.check(c.inbox_read_at is null, 'A: unread message in the copy stays unread');

  perform pg_temp.check((select count(*) from crm_interactions where contact_id = k) = 3, 'A: all messages on the keeper');
  perform pg_temp.check((select count(*) from crm_contact_tags where contact_id = k) = 2, 'A: tags: shared once + the copy''s own');
  perform pg_temp.check((select count(*) from crm_campaign_recipients where campaign_id = v_camp) = 1, 'A: one recipient per campaign');
  perform pg_temp.check(
    (select audience -> 'contact_ids' = jsonb_build_array(k::text) and total_recipients = 1
       from crm_campaigns where id = v_camp_aud),
    'A: campaign audience rewritten without repeats');

  perform pg_temp.check(not exists (select 1 from crm_leads where id = v_lead_repeat), 'A: repeated lead dropped');
  perform pg_temp.check((select contact_id from crm_leads where id = v_lead_ref) = k, 'A: referenced lead kept and moved');
  perform pg_temp.check((select contact_id from crm_leads where id = v_lead_k) = k, 'A: keeper''s lead untouched');
  perform pg_temp.check(
    (select contact_id = k and updated_at = v_old from crm_deals where id = v_deal),
    'A: moved deal keeps its updated_at');

  select * into m from crm_contact_merges where removed_id = d;
  perform pg_temp.check(m.keeper_id = k and m.reason = 'test', 'A: log row');
  perform pg_temp.check(m.removed_row ->> 'first_name' = 'Ana', 'A: log keeps the removed row');
  perform pg_temp.check(m.keeper_before ->> 'first_name' = 'Cliente', 'A: log keeps the keeper before');
  perform pg_temp.check(jsonb_array_length(m.moved -> 'crm_interactions') = 2, 'A: log: moved messages');
  perform pg_temp.check(m.moved -> 'crm_leads' = jsonb_build_array(v_lead_ref::text), 'A: log: moved leads');
  perform pg_temp.check(m.moved -> 'crm_deals' = jsonb_build_array(v_deal::text), 'A: log: moved deal');
  perform pg_temp.check(jsonb_array_length(m.moved -> 'crm_contact_tags') = 1, 'A: log: moved tag row');
  perform pg_temp.check(jsonb_array_length(m.moved -> 'crm_campaigns.audience') = 1, 'A: log: rewritten audience');
  perform pg_temp.check(
    m.dropped -> 'crm_leads' -> 0 ->> 'id' = v_lead_repeat::text
      and m.dropped -> 'crm_leads' -> 0 ->> 'contact_id' = d::text
      and (m.dropped -> 'crm_leads' -> 0 ->> 'updated_at')::timestamptz = v_old,
    'A: log: dropped lead as it was before the merge');
  perform pg_temp.check(m.dropped -> 'crm_contact_tags' -> 0 ->> 'contact_id' = d::text, 'A: log: dropped tag row');
  perform pg_temp.check(m.dropped -> 'crm_campaign_recipients' -> 0 ->> 'contact_id' = d::text, 'A: log: dropped recipient');
  perform pg_temp.check(
    (v_res -> 'moved_counts' ->> 'crm_interactions')::int = 2
      and (v_res -> 'dropped_counts' ->> 'crm_leads')::int = 1,
    'A: summary counts');

  perform pg_temp.check(public.crm_contact_merged_into(d) = k, 'A: old link redirects to the keeper');
  perform pg_temp.check(public.crm_contact_merged_into(k) is null, 'A: keeper was never merged away');

  -- After the merge the trigger is back to normal.
  update crm_deals set title = title where id = v_deal;
  perform pg_temp.check((select updated_at from crm_deals where id = v_deal) = now(), 'A: later edits get now()');
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Refusals: different WhatsApp / Instagram / Facebook, same contact twice.
--    Nothing changes.
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
  k uuid;
  d uuid;
begin
  for r in
    select * from (values
      ('whatsapp_phone', '+573000000002', '+573000000003', 'los contactos tienen WhatsApp diferentes'),
      ('whatsapp_phone', 'CO.3312345678900002', '+573000000002', 'los contactos tienen WhatsApp diferentes'),
      ('instagram_id', '17840000000000002', '17840000000000003', 'los contactos tienen Instagram diferentes'),
      ('facebook_id', '27000000000000002', '27000000000000003', 'los contactos tienen Facebook diferentes')
    ) as t(col, a, b, msg)
  loop
    execute format('insert into crm_contacts (first_name, %I) values (''Juan'', $1) returning id', r.col)
      into k using r.a;
    execute format('insert into crm_contacts (first_name, %I) values (''Juan'', $1) returning id', r.col)
      into d using r.b;
    insert into crm_interactions (contact_id, type, direction) values (d, 'whatsapp_message', 'inbound');
    begin
      perform public.crm_merge_contacts(k, d, 'test');
      perform pg_temp.check(false, format('B: merged two different %s', r.col));
    exception when invalid_parameter_value then
      perform pg_temp.check(sqlerrm = r.msg, format('B: message for %s: %s', r.col, sqlerrm));
    end;
    perform pg_temp.check(
      exists (select 1 from crm_contacts where id = d)
        and (select count(*) from crm_interactions where contact_id = d) = 1,
      format('B: nothing changed for %s', r.col));
  end loop;

  begin
    perform public.crm_merge_contacts(k, k, 'test');
    perform pg_temp.check(false, 'B: merged a contact with itself');
  exception when invalid_parameter_value then
    null;
  end;
  begin
    perform public.crm_merge_contacts(k, gen_random_uuid(), 'test');
    perform pg_temp.check(false, 'B: merged a contact that does not exist');
  exception when no_data_found then
    null;
  end;
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. One WhatsApp, two forms: a user id and its legacy digits-only form.
--    The id stays; the legacy digits never come back as a phone.
-- ---------------------------------------------------------------------------
do $$
declare
  k uuid;
  d uuid;
  c crm_contacts%rowtype;
begin
  -- Keeper has the id, the copy the legacy form (phone = the digits).
  insert into crm_contacts (first_name, last_name, whatsapp_phone, phone)
  values ('Cliente', 'oculto …0011', 'CO.3312345678900011', null) returning id into k;
  insert into crm_contacts (first_name, whatsapp_phone, phone)
  values ('3312345678900011', '3312345678900011', '3312345678900011') returning id into d;
  perform public.crm_merge_contacts(k, d, 'test');
  select * into c from crm_contacts where id = k;
  perform pg_temp.check(c.whatsapp_phone = 'CO.3312345678900011' and c.phone is null,
    'C: id keeper + legacy copy: id kept, no fake phone');

  -- The other way round: keeper legacy, copy with the id.
  insert into crm_contacts (first_name, whatsapp_phone, phone)
  values ('Pedro', '3312345678900012', '3312345678900012') returning id into k;
  insert into crm_contacts (first_name, last_name, whatsapp_phone, phone)
  values ('Cliente', 'oculto …0012', 'CO.3312345678900012', null) returning id into d;
  perform public.crm_merge_contacts(k, d, 'test');
  select * into c from crm_contacts where id = k;
  perform pg_temp.check(c.whatsapp_phone = 'CO.3312345678900012' and c.phone is null and c.first_name = 'Pedro',
    'C: legacy keeper + id copy: id taken, fake phone dropped, name kept');

  -- A real phone typed by the team survives next to the id.
  insert into crm_contacts (first_name, whatsapp_phone, phone)
  values ('Luisa', 'CO.3312345678900013', '+573000000013') returning id into k;
  insert into crm_contacts (first_name, whatsapp_phone, phone)
  values ('3312345678900013', '3312345678900013', '3312345678900013') returning id into d;
  perform public.crm_merge_contacts(k, d, 'test');
  select * into c from crm_contacts where id = k;
  perform pg_temp.check(c.whatsapp_phone = 'CO.3312345678900013' and c.phone = '+573000000013',
    'C: a real phone next to the id is kept');
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. inbox_read_at: a message unread in either copy stays unread.
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
  k uuid;
  d uuid;
  v_got timestamptz;
begin
  for r in
    select * from (values
      -- case, keeper read, keeper inbound, copy read, copy inbound, expected
      ('nothing unread: later mark', '2026-03-01 10:05-05', '2026-03-01 10:00-05',
                                     '2026-03-01 09:00-05', '2026-03-01 08:00-05', '2026-03-01 10:05-05'),
      ('keeper unread: its mark',    '2026-03-01 10:05-05', '2026-03-01 10:10-05',
                                     '2026-03-01 10:20-05', '2026-03-01 10:15-05', '2026-03-01 10:05-05'),
      ('copy unread: its mark',      '2026-03-01 10:20-05', '2026-03-01 10:15-05',
                                     '2026-03-01 10:05-05', '2026-03-01 10:10-05', '2026-03-01 10:05-05'),
      ('both unread: earlier mark',  '2026-03-01 10:05-05', '2026-03-01 10:10-05',
                                     '2026-03-01 09:00-05', '2026-03-01 09:30-05', '2026-03-01 09:00-05'),
      ('never read with a message',  '2026-03-01 10:05-05', '2026-03-01 10:00-05',
                                     null,                  '2026-03-01 09:30-05', null),
      ('never read, no message',     null,                  null,
                                     '2026-03-01 10:00-05', null,                  '2026-03-01 10:00-05')
    ) as t(what, k_read, k_in, d_read, d_in, expected)
  loop
    insert into crm_contacts (first_name, inbox_read_at) values ('Juan', r.k_read::timestamptz) returning id into k;
    insert into crm_contacts (first_name, inbox_read_at) values ('Juan', r.d_read::timestamptz) returning id into d;
    if r.k_in is not null then
      insert into crm_interactions (contact_id, type, direction, occurred_at)
      values (k, 'instagram_message', 'inbound', r.k_in::timestamptz);
    end if;
    if r.d_in is not null then
      insert into crm_interactions (contact_id, type, direction, occurred_at)
      values (d, 'instagram_message', 'inbound', r.d_in::timestamptz);
    end if;
    perform public.crm_merge_contacts(k, d, 'test');
    select inbox_read_at into v_got from crm_contacts where id = k;
    perform pg_temp.check(v_got is not distinct from r.expected::timestamptz,
      format('D: %s: got %s, expected %s', r.what, v_got, r.expected));
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. Bot state: off by hand wins, then the latest pause, then on.
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
  k uuid;
  d uuid;
  c crm_contacts%rowtype;
begin
  for r in
    select * from (values
      (true, null, false, '2026-03-01 10:00-05', false, '2026-03-01 10:00-05'),
      (false, '2026-03-01 09:00-05', false, '2026-03-01 10:00-05', false, '2026-03-01 10:00-05'),
      (false, null, false, '2026-03-01 10:00-05', false, null),
      (true, null, true, null, true, null)
    ) as t(k_on, k_paused, d_on, d_paused, expected_on, expected_paused)
  loop
    insert into crm_contacts (first_name, ai_enabled, ai_paused_at)
    values ('Juan', r.k_on, r.k_paused::timestamptz) returning id into k;
    insert into crm_contacts (first_name, ai_enabled, ai_paused_at)
    values ('Juan', r.d_on, r.d_paused::timestamptz) returning id into d;
    perform public.crm_merge_contacts(k, d, 'test');
    select * into c from crm_contacts where id = k;
    perform pg_temp.check(c.ai_enabled = r.expected_on
                            and c.ai_paused_at is not distinct from r.expected_paused::timestamptz,
      format('E: bot %s/%s + %s/%s gave %s/%s', r.k_on, r.k_paused, r.d_on, r.d_paused,
             c.ai_enabled, c.ai_paused_at));
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. Who may call what. As postgres here, so each case switches role inside
--    a block whose exception handler undoes the switch. Failures there are
--    plain RAISEs (P0001): a call that itself needed a privilege could fail
--    with insufficient_privilege and be taken for the expected refusal.
-- ---------------------------------------------------------------------------
do $$
declare
  k uuid;
  d uuid;
begin
  insert into crm_contacts (first_name) values ('Juan') returning id into k;
  insert into crm_contacts (first_name) values ('Juan') returning id into d;

  begin
    set local role anon;
    perform public.crm_merge_contacts(k, d, 'test');
    raise exception 'FAILED: F: anon merged two contacts';
  exception when insufficient_privilege then
    null;
  end;
  begin
    set local role anon;
    perform public.merge_crm_contacts(k, d);
    raise exception 'FAILED: F: anon merged through the old function';
  exception when insufficient_privilege then
    null;
  end;
  begin
    set local role anon;
    perform 1 from public.crm_contact_merges;
    raise exception 'FAILED: F: anon read the merge log';
  exception when insufficient_privilege then
    null;
  end;
  begin
    -- Signed in, but not on the CRM team.
    perform set_config('request.jwt.claims',
      '{"sub": "00000000-0000-4000-8000-000000000000", "role": "authenticated"}', true);
    set local role authenticated;
    perform public.crm_merge_contacts(k, d, 'test');
    raise exception 'FAILED: F: a non-member merged two contacts';
  exception when insufficient_privilege then
    perform pg_temp.check(sqlerrm = 'permiso denegado', 'F: non-member message: ' || sqlerrm);
  end;
  begin
    set local role authenticated;
    perform public.crm_merge_duplicate_contacts(true);
    raise exception 'FAILED: F: authenticated ran the bulk dedup';
  exception when insufficient_privilege then
    null;
  end;

  perform pg_temp.check(current_user = session_user, 'F: role restored');
  perform pg_temp.check(exists (select 1 from crm_contacts where id = d), 'F: nothing merged');
end;
$$;

-- ---------------------------------------------------------------------------
-- 10. A multi-column foreign key to crm_contacts or crm_leads: the merge
--     refuses instead of letting the delete cascade its rows away. Last,
--     because the index and the foreign key hold crm_leads until the ROLLBACK.
--     A regular table (a temporary one cannot reference crm_leads); the
--     ROLLBACK removes it.
-- ---------------------------------------------------------------------------
create unique index t_crm_leads_id_contact on public.crm_leads (id, contact_id);
create table public.t_contact_dedup_multi_fk (
  lead_id uuid,
  contact_id uuid,
  foreign key (lead_id, contact_id) references public.crm_leads (id, contact_id) on delete cascade
);

do $$
declare
  k uuid;
  d uuid;
begin
  insert into crm_contacts (first_name) values ('Juan') returning id into k;
  insert into crm_contacts (first_name) values ('Juan') returning id into d;
  begin
    perform public.crm_merge_contacts(k, d, 'test');
    perform pg_temp.check(false, 'G: merged with a multi-column foreign key present');
  exception when feature_not_supported then
    null;
  end;
  perform pg_temp.check(exists (select 1 from crm_contacts where id = d), 'G: nothing merged');
  raise notice 'contact_dedup: all tests passed';
end;
$$;

rollback;
