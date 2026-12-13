-- Duplicate contacts: one identity key per WhatsApp address, a merge that keeps
-- every row of history (with a log that allows undoing it), and the bulk dedup
-- that 009 runs right before creating the unique indexes.
--
-- No contact row changes here, but this is NOT purely additive, so it needs
-- the owner's yes just like 009 (CLAUDE.md: only new functions and indexes go
-- in without asking). Besides new functions and an empty log table:
--   * merge_crm_contacts, behind the merge dialog, is replaced: it now moves
--     all 15 child tables instead of 7 (the other 8 were deleted with the
--     duplicate), drops repeated leads, rewrites campaign audiences and
--     refuses two contacts with different WhatsApp / Instagram / Facebook.
--     PUBLIC and anon lose EXECUTE on it: today anyone holding the public API
--     key can merge contacts.
--   * the updated_at triggers (crm_update_timestamp, set_updated_at) keep the
--     date of a row that a merge only re-points to the keeper.
--
-- Security: in schema public, pg_default_acl gives anon/authenticated ALL on
-- new tables and EXECUTE on new functions, so everything below states its
-- grants explicitly. A "direct connection" is a SQL session that did not come
-- through the API: no JWT claims and not the API's login role (authenticator).
--
-- Tests: supabase/tests/contact_dedup.sql (synthetic rows, ends in ROLLBACK).

-- ---------------------------------------------------------------------------
-- 1. WhatsApp identity key. Must give exactly what whatsappKey() in
--    lib/contacts/identity.ts gives; the shared cases live in
--    lib/contacts/whatsapp-key-cases.ts and supabase/tests/contact_dedup.sql.
--    Leading and trailing spaces are ignored. Then:
--    * a WhatsApp user id (isWhatsAppUserId in lib/utils.ts: two capital
--      letters, ".", optional "ENT.", letters and digits) whose part after the
--      prefix is 16 or more digits -> those digits. That is also the key of
--      the digits-only form such ids were stored in until December 2026, and
--      no phone has more than 15 digits, so it never takes a phone's key;
--    * any other user id (with letters, or 15 digits or fewer) -> the id
--      itself, untouched: no letter is dropped, so two ids never collide, and
--      it never takes a phone's key (that one is digits only);
--    * anything else: the digits 0-9 only, with "57" in front of 10 digits
--      that start with 3 (a Colombian mobile); nothing left -> NULL, so the
--      row stays out of the unique index.
--    '[^0-9]', not '\D': with the database's ICU locale '\D' keeps non-ASCII
--    digits (fullwidth, Arabic-Indic). Bracket ranges compare code points, so
--    no locale is involved and the TS twin gives the same result.
--    Executable by every role: unique-index maintenance evaluates it as the
--    role that inserts or updates the contact.
-- ---------------------------------------------------------------------------
create or replace function public.crm_whatsapp_key(p_address text)
returns text
language sql
immutable
parallel safe
set search_path = pg_catalog
as $$
  select case
    when s.v ~ '^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$' then
      case when s.rest ~ '^[0-9]{16,}$' then s.rest else s.v end
    when s.d = '' then null
    when length(s.d) = 10 and left(s.d, 1) = '3' then '57' || s.d
    else s.d
  end
  from (
    select t.v,
           regexp_replace(t.v, '^[A-Z]{2}\.(ENT\.)?', '') as rest,
           regexp_replace(t.v, '[^0-9]', '', 'g') as d
      from (select btrim(coalesce(p_address, ''), ' ') as v) t
  ) s
$$;

comment on function public.crm_whatsapp_key(text) is
  'Identity key of a WhatsApp address: a phone''s digits (57 before a 10-digit mobile); a user id with 16+ digits = those digits, like its legacy digits-only form; any other user id = itself. Twin of whatsappKey() in lib/contacts/identity.ts.';

-- ---------------------------------------------------------------------------
-- 2. Names the system invents when it has no real one: "Instagram" + "User 123456",
--    "Facebook" + "User 123456", "Facebook" + "Lead" (a Lead Ads form without
--    a name), "Cliente" + "oculto …1234", "Usuario …", a first_name that is
--    only a phone or digits, or an empty first_name.
-- ---------------------------------------------------------------------------
create or replace function public.crm_is_placeholder_name(p_first text, p_last text)
returns boolean
language sql
immutable
parallel safe
set search_path = pg_catalog
as $$
  select
    btrim(coalesce(p_first, '')) = ''
    or btrim(p_first) ~ '^\+?\d{6,}$'
    or btrim(btrim(coalesce(p_first, '')) || ' ' || btrim(coalesce(p_last, '')))
       ~* '^((instagram|facebook) (user|lead)|cliente oculto|usuario)( |$)'
    or btrim(btrim(coalesce(p_first, '')) || ' ' || btrim(coalesce(p_last, '')))
       ~* '^(instagram|facebook|cliente|usuario)$'
$$;

-- ---------------------------------------------------------------------------
-- 3. Merge log. One row per removed contact: the full deleted row, the keeper
--    before the merge, the ids (or full rows) of every child row moved and the
--    rows deleted as redundant (as they were before the merge). keeper_id has
--    no FK on purpose: the log must survive whatever happens to the keeper
--    later. Also serves the redirect from an old /contacts/<id> link
--    (crm_contact_merged_into).
--    RLS on with no policies and no grants: only SECURITY DEFINER functions
--    and the service role read it.
-- ---------------------------------------------------------------------------
create table if not exists public.crm_contact_merges (
  id uuid primary key default gen_random_uuid(),
  merged_at timestamptz not null default now(),
  keeper_id uuid not null,
  removed_id uuid not null unique,
  reason text,
  merged_by uuid,
  removed_row jsonb,
  keeper_before jsonb,
  moved jsonb,
  dropped jsonb
);

create index if not exists crm_contact_merges_keeper_idx
  on public.crm_contact_merges (keeper_id);

alter table public.crm_contact_merges enable row level security;
revoke all on table public.crm_contact_merges from anon, authenticated, public;

-- ---------------------------------------------------------------------------
-- 4. updated_at triggers. A merge re-points child rows (deals, leads, tasks,
--    notes, quotes…) to the keeper. That is not an edit, and reports read
--    updated_at (closed deals of the month, app/actions/analytics.ts): a deal
--    won months ago must not count again this month. While crm_merge_contacts
--    moves rows it sets crm.merging = 'on' for its transaction and these
--    triggers keep the row's old date. Otherwise unchanged: now().
--    Both are BEFORE UPDATE triggers; TG_OP is checked anyway, since OLD is
--    NULL on INSERT.
-- ---------------------------------------------------------------------------
create or replace function public.crm_update_timestamp()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'UPDATE' and current_setting('crm.merging', true) = 'on' then
    NEW.updated_at = OLD.updated_at;
  else
    NEW.updated_at = now();
  end if;
  return NEW;
end;
$$;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' and current_setting('crm.merging', true) = 'on' then
    NEW.updated_at = OLD.updated_at;
  else
    NEW.updated_at = now();
  end if;
  return NEW;
end;
$$;

-- ---------------------------------------------------------------------------
-- Internal helper: single-column foreign keys that point at a table. Lets the
-- merge move (and check) every child table, including ones added later. A
-- multi-column foreign key to crm_contacts or crm_leads is not handled: the
-- merge refuses to run while one exists (its rows would cascade away).
-- ---------------------------------------------------------------------------
create or replace function public.crm_fk_children(p_parent regclass)
returns table (sch text, tbl text, col text, has_id boolean)
language sql
stable
set search_path = pg_catalog
as $$
  select n.nspname::text, cl.relname::text, a.attname::text,
         exists (
           select 1 from pg_attribute x
           where x.attrelid = con.conrelid and x.attname = 'id'
             and x.attnum > 0 and not x.attisdropped
         )
  from pg_constraint con
  join pg_class cl on cl.oid = con.conrelid
  join pg_namespace n on n.oid = cl.relnamespace
  join pg_attribute a on a.attrelid = con.conrelid and a.attnum = con.conkey[1]
  where con.contype = 'f'
    and con.confrelid = p_parent
    and cardinality(con.conkey) = 1
  order by 1, 2, 3
$$;

revoke all on function public.crm_fk_children(regclass) from public, anon, authenticated;
grant execute on function public.crm_fk_children(regclass) to service_role;

-- ---------------------------------------------------------------------------
-- 5. Merge p_duplicate into p_keeper. Returns
--    {keeper_id, removed_id, moved_counts:{table:n}, dropped_counts:{table:n}}.
--    Errors (nothing changes):
--      42501 'permiso denegado';
--      22023 same/missing ids, or 'los contactos tienen WhatsApp diferentes'
--            (also Instagram / Facebook): two ways to reach the customer,
--            maybe two people, and the contact keeps only one. Merging would
--            drop the other in silence: its next message would create a new
--            contact with the bot on, and replies to the history it brought
--            would go to the other number. To merge them anyway, first remove
--            the identifier from one of the two;
--      P0002 'contacto no encontrado: <id>';
--      0A000 a multi-column foreign key points at crm_contacts or crm_leads.
-- ---------------------------------------------------------------------------
create or replace function public.crm_merge_contacts(
  p_keeper uuid,
  p_duplicate uuid,
  p_reason text default 'manual'
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  c_user_id constant text := '^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$';
  v_keep crm_contacts%rowtype;
  v_dup crm_contacts%rowtype;
  v_fk record;
  v_lead record;
  v_camp record;
  v_key text;
  v_rows jsonb;
  v_n bigint;
  v_ref boolean;
  v_bad_fk text;
  v_moved jsonb := '{}'::jsonb;
  v_dropped jsonb := '{}'::jsonb;
  v_campaigns jsonb := '[]'::jsonb;
  v_dup_leads jsonb;
  v_moved_lead_ids uuid[];
  v_dropped_leads jsonb := '[]'::jsonb;
  v_dropped_lead_ids uuid[] := '{}'::uuid[];
  v_old_len int;
  v_new_ids jsonb;
  v_keep_wa text;
  v_dup_wa text;
  v_keep_wa_key text;
  v_dup_wa_key text;
  v_wa text;
  v_wa_is_id boolean;
  v_phone text;
  v_keep_unread boolean;
  v_dup_unread boolean;
  v_inbox_read_at timestamptz;
  v_keep_off boolean;
  v_dup_off boolean;
  v_keep_paused boolean;
  v_dup_paused boolean;
  v_ai_enabled boolean;
  v_ai_paused_at timestamptz;
  v_first text;
  v_last text;
  v_interests text[];
  v_moved_counts jsonb;
  v_dropped_counts jsonb;
begin
  -- Direct connection, service role, or an active CRM team member.
  if not (
       coalesce(current_setting('request.jwt.claims', true), '') = ''
       and coalesce(current_setting('request.jwt.claim.role', true), '') = ''
       and session_user::text <> 'authenticator'
     )
     and coalesce(auth.role(), '') <> 'service_role'
     and not coalesce(is_crm_team_member(), false) then
    raise exception 'permiso denegado' using errcode = '42501';
  end if;

  -- The moves below only follow single-column foreign keys
  -- (crm_fk_children). A multi-column one would neither move nor be checked,
  -- and the final delete would cascade its rows away.
  select format('%s (%s)', con.conname, con.conrelid::regclass) into v_bad_fk
    from pg_constraint con
   where con.contype = 'f'
     and con.confrelid in ('public.crm_contacts'::regclass, 'public.crm_leads'::regclass)
     and cardinality(con.conkey) > 1
   order by con.conname
   limit 1;
  if v_bad_fk is not null then
    raise exception 'fusión abortada: la llave foránea % tiene varias columnas y crm_merge_contacts no sabe moverla', v_bad_fk
      using errcode = '0A000';
  end if;

  -- a. Two distinct, existing contacts, locked in id order (no deadlock with
  --    a merge running the other way).
  if p_keeper is null or p_duplicate is null then
    raise exception 'faltan los contactos a fusionar' using errcode = '22023';
  end if;
  if p_keeper = p_duplicate then
    raise exception 'no se puede fusionar un contacto consigo mismo' using errcode = '22023';
  end if;

  perform 1 from crm_contacts
   where id in (p_keeper, p_duplicate)
   order by id
   for update;

  -- b. Snapshots (taken after the lock, so nothing changes under us).
  select * into v_keep from crm_contacts where id = p_keeper;
  if not found then
    raise exception 'contacto no encontrado: %', p_keeper using errcode = 'P0002';
  end if;
  select * into v_dup from crm_contacts where id = p_duplicate;
  if not found then
    raise exception 'contacto no encontrado: %', p_duplicate using errcode = 'P0002';
  end if;

  -- Identifiers. The keeper ends up with one WhatsApp, one Instagram and one
  -- Facebook; if the two copies hold different ones, refuse (see the header).
  -- The wording avoids "distint…": the CRM reads that as "consigo mismo".
  v_keep_wa := nullif(v_keep.whatsapp_phone, '');
  v_dup_wa := nullif(v_dup.whatsapp_phone, '');
  v_keep_wa_key := crm_whatsapp_key(v_keep_wa);
  v_dup_wa_key := crm_whatsapp_key(v_dup_wa);
  if v_keep_wa_key <> v_dup_wa_key then
    raise exception 'los contactos tienen WhatsApp diferentes'
      using errcode = '22023', detail = 'whatsapp_phone';
  end if;
  if nullif(v_keep.instagram_id, '') <> nullif(v_dup.instagram_id, '') then
    raise exception 'los contactos tienen Instagram diferentes'
      using errcode = '22023', detail = 'instagram_id';
  end if;
  if nullif(v_keep.facebook_id, '') <> nullif(v_dup.facebook_id, '') then
    raise exception 'los contactos tienen Facebook diferentes'
      using errcode = '22023', detail = 'facebook_id';
  end if;

  -- The same WhatsApp written two ways: keep the form the code writes today
  -- (normalizePhone): a user id ("CO.…") before its legacy digits-only form,
  -- "+57…" before "57…". An address without a key (no digits) gives way to
  -- one that has it.
  v_wa := case
    when v_keep_wa is null then v_dup_wa
    when v_dup_wa is null then v_keep_wa
    when v_keep_wa_key is null and v_dup_wa_key is not null then v_dup_wa
    when v_dup_wa_key is null then v_keep_wa
    when btrim(v_dup_wa, ' ') ~ c_user_id and not btrim(v_keep_wa, ' ') ~ c_user_id then v_dup_wa
    when btrim(v_keep_wa, ' ') ~ c_user_id then v_keep_wa
    when left(btrim(v_dup_wa, ' '), 1) = '+' and left(btrim(v_keep_wa, ' '), 1) <> '+' then v_dup_wa
    else v_keep_wa
  end;

  -- phone: the keeper's, else the duplicate's; but when the WhatsApp is a
  -- user id, a phone that is only that id's digits (how the legacy form
  -- filled phone) is no phone, as upgradeLegacyContact already decided.
  v_wa_is_id := coalesce(btrim(v_wa, ' ') ~ c_user_id, false);
  v_phone := case
    when nullif(v_keep.phone, '') is not null
         and not (v_wa_is_id and coalesce(crm_whatsapp_key(v_keep.phone) = crm_whatsapp_key(v_wa), false))
      then v_keep.phone
    when nullif(v_dup.phone, '') is not null
         and not (v_wa_is_id and coalesce(crm_whatsapp_key(v_dup.phone) = crm_whatsapp_key(v_wa), false))
      then v_dup.phone
  end;

  -- Unread state per copy, with the inbox's own rule (crm_inbox_conversations,
  -- migration 007): an inbound chat message after inbox_read_at, or any
  -- inbound one when it is NULL. Read before the rows move.
  v_keep_unread := exists (
    select 1 from crm_interactions u
     where u.contact_id = p_keeper
       and u.direction = 'inbound'
       and u.type in ('whatsapp_message', 'facebook_message', 'instagram_message')
       and (v_keep.inbox_read_at is null or u.occurred_at > v_keep.inbox_read_at)
  );
  v_dup_unread := exists (
    select 1 from crm_interactions u
     where u.contact_id = p_duplicate
       and u.direction = 'inbound'
       and u.type in ('whatsapp_message', 'facebook_message', 'instagram_message')
       and (v_dup.inbox_read_at is null or u.occurred_at > v_dup.inbox_read_at)
  );

  -- The duplicate's leads as they are now (contact_id, updated_at), for the
  -- log of the ones step e drops.
  select coalesce(jsonb_object_agg(l.id::text, to_jsonb(l)), '{}'::jsonb) into v_dup_leads
    from crm_leads l
   where l.contact_id = p_duplicate;

  -- c. Child rows that would break a unique constraint once re-pointed: the
  --    keeper already has that tag / is already in that campaign.
  with d as (
    delete from crm_contact_tags t
     where t.contact_id = p_duplicate
       and exists (
         select 1 from crm_contact_tags k
          where k.contact_id = p_keeper and k.tag_id = t.tag_id
       )
    returning t.*
  )
  select coalesce(jsonb_agg(to_jsonb(d)), '[]'::jsonb) into v_rows from d;
  if jsonb_array_length(v_rows) > 0 then
    v_dropped := v_dropped || jsonb_build_object('crm_contact_tags', v_rows);
  end if;

  with d as (
    delete from crm_campaign_recipients r
     where r.contact_id = p_duplicate
       and exists (
         select 1 from crm_campaign_recipients k
          where k.contact_id = p_keeper and k.campaign_id = r.campaign_id
       )
    returning r.*
  )
  select coalesce(jsonb_agg(to_jsonb(d)), '[]'::jsonb) into v_rows from d;
  if jsonb_array_length(v_rows) > 0 then
    v_dropped := v_dropped || jsonb_build_object('crm_campaign_recipients', v_rows);
  end if;

  -- From here until the duplicate is gone, re-pointed rows keep their
  -- updated_at (section 4). Transaction-local; switched off before step i.
  perform set_config('crm.merging', 'on', true);

  -- d. Move every child row, whatever table it lives in.
  for v_fk in select * from crm_fk_children('public.crm_contacts'::regclass) loop
    v_key := case when v_fk.sch = 'public' then v_fk.tbl else v_fk.sch || '.' || v_fk.tbl end
          || case when v_fk.col = 'contact_id' then '' else '.' || v_fk.col end;
    if v_fk.has_id then
      execute format(
        'with m as (update %I.%I set %I = $1 where %I = $2 returning id)
         select coalesce(jsonb_agg(m.id order by m.id), ''[]''::jsonb) from m',
        v_fk.sch, v_fk.tbl, v_fk.col, v_fk.col)
        into v_rows using p_keeper, p_duplicate;
    else
      execute format(
        'with m as (update %I.%I t set %I = $1 where t.%I = $2 returning t.*)
         select coalesce(jsonb_agg(to_jsonb(m)), ''[]''::jsonb) from m',
        v_fk.sch, v_fk.tbl, v_fk.col, v_fk.col)
        into v_rows using p_keeper, p_duplicate;
    end if;
    if jsonb_array_length(v_rows) > 0 then
      v_moved := v_moved || jsonb_build_object(v_key, v_rows);
    end if;
  end loop;

  -- e. A lead that moved over and repeats one the keeper already had (same
  --    status, created within 10 minutes) and that nothing references. The
  --    log keeps it as it was before the move (the duplicate's contact_id).
  v_moved_lead_ids := array(
    select jsonb_array_elements_text(coalesce(v_moved -> 'crm_leads', '[]'::jsonb))::uuid
  );
  if cardinality(v_moved_lead_ids) > 0 then
    for v_lead in
      select l.* from crm_leads l
       where l.id = any(v_moved_lead_ids)
       order by l.created_at, l.id
    loop
      continue when not exists (
        select 1 from crm_leads k
         where k.contact_id = p_keeper
           and not (k.id = any(v_moved_lead_ids))
           and k.status is not distinct from v_lead.status
           and abs(extract(epoch from (k.created_at - v_lead.created_at))) <= 600
      );
      v_ref := false;
      for v_fk in select * from crm_fk_children('public.crm_leads'::regclass) loop
        execute format('select exists (select 1 from %I.%I where %I = $1)',
                       v_fk.sch, v_fk.tbl, v_fk.col)
          into v_ref using v_lead.id;
        exit when v_ref;
      end loop;
      continue when v_ref;
      delete from crm_leads where id = v_lead.id;
      v_dropped_leads := v_dropped_leads
        || jsonb_build_array(coalesce(v_dup_leads -> v_lead.id::text, to_jsonb(v_lead)));
      v_dropped_lead_ids := v_dropped_lead_ids || v_lead.id;
    end loop;

    if cardinality(v_dropped_lead_ids) > 0 then
      v_dropped := v_dropped || jsonb_build_object('crm_leads', v_dropped_leads);
      select coalesce(jsonb_agg(to_jsonb(x.id) order by x.id), '[]'::jsonb) into v_rows
        from unnest(v_moved_lead_ids) as x(id)
       where not (x.id = any(v_dropped_lead_ids));
      if jsonb_array_length(v_rows) > 0 then
        v_moved := jsonb_set(v_moved, '{crm_leads}', v_rows);
      else
        v_moved := v_moved - 'crm_leads';
      end if;
    end if;
  end if;

  -- f. Campaign audiences keep contact ids in JSON (no FK): swap the duplicate
  --    for the keeper, drop repeats, keep the order.
  for v_camp in
    select c.id, c.audience, c.total_recipients
      from crm_campaigns c
     where jsonb_typeof(c.audience -> 'contact_ids') = 'array'
       and c.audience -> 'contact_ids' @> jsonb_build_array(p_duplicate::text)
     order by c.id
     for update
  loop
    v_old_len := jsonb_array_length(v_camp.audience -> 'contact_ids');
    select coalesce(jsonb_agg(to_jsonb(s.v) order by s.first_ord), '[]'::jsonb) into v_new_ids
      from (
        select e.v, min(e.ord) as first_ord
          from (
            select case when x.val = p_duplicate::text then p_keeper::text else x.val end as v,
                   x.ord
              from jsonb_array_elements_text(v_camp.audience -> 'contact_ids')
                   with ordinality as x(val, ord)
          ) e
         group by e.v
      ) s;
    update crm_campaigns
       set audience = jsonb_set(audience, '{contact_ids}', v_new_ids),
           total_recipients = case
             when total_recipients = v_old_len then jsonb_array_length(v_new_ids)
             else total_recipients
           end
     where id = v_camp.id;
    v_campaigns := v_campaigns || jsonb_build_array(jsonb_build_object(
      'id', v_camp.id,
      'contact_ids_before', v_camp.audience -> 'contact_ids',
      'total_recipients_before', v_camp.total_recipients
    ));
  end loop;
  if jsonb_array_length(v_campaigns) > 0 then
    v_moved := v_moved || jsonb_build_object('crm_campaigns.audience', v_campaigns);
  end if;

  -- g. Nothing may still point at the duplicate: the delete would cascade it away.
  for v_fk in select * from crm_fk_children('public.crm_contacts'::regclass) loop
    execute format('select count(*) from %I.%I where %I = $1', v_fk.sch, v_fk.tbl, v_fk.col)
      into v_n using p_duplicate;
    if v_n > 0 then
      raise exception 'fusión abortada: % filas de %.% siguen apuntando al duplicado',
        v_n, v_fk.tbl, v_fk.col;
    end if;
  end loop;

  -- h. Delete the duplicate first: its identifiers are gone before the keeper
  --    takes them, so a unique index never sees two rows with them.
  delete from crm_contacts where id = p_duplicate;

  perform set_config('crm.merging', 'off', true);

  -- i. Merged fields on the keeper.
  --    Bot state (lib/ai/should-reply.ts): ai_enabled=false with no
  --    ai_paused_at is "off by hand" and never expires; with a timestamp it is
  --    a pause that does.
  v_keep_off := not v_keep.ai_enabled and v_keep.ai_paused_at is null;
  v_dup_off := not v_dup.ai_enabled and v_dup.ai_paused_at is null;
  v_keep_paused := not v_keep.ai_enabled and v_keep.ai_paused_at is not null;
  v_dup_paused := not v_dup.ai_enabled and v_dup.ai_paused_at is not null;
  if v_keep_off or v_dup_off then
    v_ai_enabled := false;
    v_ai_paused_at := null;
  elsif v_keep_paused or v_dup_paused then
    v_ai_enabled := false;
    v_ai_paused_at := greatest(
      case when v_keep_paused then v_keep.ai_paused_at end,
      case when v_dup_paused then v_dup.ai_paused_at end
    );
  else
    v_ai_enabled := true;
    v_ai_paused_at := null;
  end if;

  if crm_is_placeholder_name(v_keep.first_name, v_keep.last_name)
     and not crm_is_placeholder_name(v_dup.first_name, v_dup.last_name) then
    v_first := v_dup.first_name;
    v_last := v_dup.last_name;
  else
    v_first := v_keep.first_name;
    v_last := v_keep.last_name;
  end if;

  if v_keep.interests is null and v_dup.interests is null then
    v_interests := null;
  else
    v_interests := array(
      select u.x
        from unnest(coalesce(v_keep.interests, '{}'::text[]) || coalesce(v_dup.interests, '{}'::text[]))
             with ordinality as u(x, ord)
       where u.x is not null
       group by u.x
       order by min(u.ord)
    );
  end if;

  -- inbox_read_at: a message that was unread in either copy stays unread.
  -- With unread in both, the earlier mark (NULL = never read); with unread in
  -- one, that copy's mark; with none, the later mark. At worst a message
  -- already seen shows as unread again, which is harmless; never the reverse.
  v_inbox_read_at := case
    when v_keep_unread and v_dup_unread then
      case when v_keep.inbox_read_at is null or v_dup.inbox_read_at is null then null
           else least(v_keep.inbox_read_at, v_dup.inbox_read_at) end
    when v_keep_unread then v_keep.inbox_read_at
    when v_dup_unread then v_dup.inbox_read_at
    else greatest(v_keep.inbox_read_at, v_dup.inbox_read_at)
  end;

  update crm_contacts set
    first_name = v_first,
    last_name = v_last,
    email = coalesce(nullif(v_keep.email, ''), nullif(v_dup.email, '')),
    phone = v_phone,
    whatsapp_phone = v_wa,
    facebook_id = coalesce(nullif(v_keep.facebook_id, ''), nullif(v_dup.facebook_id, '')),
    instagram_id = coalesce(nullif(v_keep.instagram_id, ''), nullif(v_dup.instagram_id, '')),
    document_id = coalesce(nullif(v_keep.document_id, ''), nullif(v_dup.document_id, '')),
    date_of_birth = coalesce(v_keep.date_of_birth, v_dup.date_of_birth),
    gender = coalesce(nullif(v_keep.gender, ''), nullif(v_dup.gender, '')),
    address = coalesce(nullif(v_keep.address, ''), nullif(v_dup.address, '')),
    neighborhood = coalesce(nullif(v_keep.neighborhood, ''), nullif(v_dup.neighborhood, '')),
    cycling_experience = coalesce(v_keep.cycling_experience, v_dup.cycling_experience),
    bike_type = coalesce(nullif(v_keep.bike_type, ''), nullif(v_dup.bike_type, '')),
    source_detail = coalesce(nullif(v_keep.source_detail, ''), nullif(v_dup.source_detail, '')),
    utm_source = coalesce(nullif(v_keep.utm_source, ''), nullif(v_dup.utm_source, '')),
    utm_medium = coalesce(nullif(v_keep.utm_medium, ''), nullif(v_dup.utm_medium, '')),
    utm_campaign = coalesce(nullif(v_keep.utm_campaign, ''), nullif(v_dup.utm_campaign, '')),
    assigned_to = coalesce(v_keep.assigned_to, v_dup.assigned_to),
    cycling_app_profile_id = coalesce(v_keep.cycling_app_profile_id, v_dup.cycling_app_profile_id),
    avatar_url = coalesce(nullif(v_keep.avatar_url, ''), nullif(v_dup.avatar_url, '')),
    interests = v_interests,
    status = case
      when v_keep.status = 'do_not_contact' or v_dup.status = 'do_not_contact'
        then 'do_not_contact'::crm_contact_status
      else v_keep.status
    end,
    ai_enabled = v_ai_enabled,
    ai_paused_at = v_ai_paused_at,
    created_at = least(v_keep.created_at, v_dup.created_at),
    -- trg_crm_contacts_updated sets now() anyway, which is never earlier.
    updated_at = greatest(v_keep.updated_at, v_dup.updated_at),
    inbox_read_at = v_inbox_read_at,
    last_admin_notified_at = greatest(v_keep.last_admin_notified_at, v_dup.last_admin_notified_at),
    last_push_notified_at = greatest(v_keep.last_push_notified_at, v_dup.last_push_notified_at)
    -- source and city stay the keeper's.
  where id = p_keeper;

  -- j. Log and summary.
  insert into crm_contact_merges
    (keeper_id, removed_id, reason, merged_by, removed_row, keeper_before, moved, dropped)
  values
    (p_keeper, p_duplicate, p_reason, auth.uid(), to_jsonb(v_dup), to_jsonb(v_keep), v_moved, v_dropped);

  select coalesce(jsonb_object_agg(e.key, jsonb_array_length(e.value)), '{}'::jsonb)
    into v_moved_counts from jsonb_each(v_moved) e;
  select coalesce(jsonb_object_agg(e.key, jsonb_array_length(e.value)), '{}'::jsonb)
    into v_dropped_counts from jsonb_each(v_dropped) e;

  return jsonb_build_object(
    'keeper_id', p_keeper,
    'removed_id', p_duplicate,
    'moved_counts', v_moved_counts,
    'dropped_counts', v_dropped_counts
  );
end;
$$;

revoke all on function public.crm_merge_contacts(uuid, uuid, text) from public, anon;
grant execute on function public.crm_merge_contacts(uuid, uuid, text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 6. The old entry point (merge dialog, POST /api/contacts/:id/merge) becomes
--    a wrapper. It used to move 7 of the 15 child tables, let the rest
--    cascade away, and was executable by anon.
-- ---------------------------------------------------------------------------
create or replace function public.merge_crm_contacts(keeper_id uuid, duplicate_id uuid)
returns uuid
language plpgsql
volatile
security invoker
set search_path = public, pg_temp
as $$
begin
  perform public.crm_merge_contacts($1, $2, 'dialog');
  return $1;
end;
$$;

revoke all on function public.merge_crm_contacts(uuid, uuid) from public, anon;
grant execute on function public.merge_crm_contacts(uuid, uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 7. Where a merged-away contact went: follows removed -> keeper (at most 10
--    hops). NULL when the id was never merged.
-- ---------------------------------------------------------------------------
create or replace function public.crm_contact_merged_into(p_id uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_current uuid := p_id;
  v_next uuid;
  v_hops int := 0;
begin
  if not (
       coalesce(current_setting('request.jwt.claims', true), '') = ''
       and coalesce(current_setting('request.jwt.claim.role', true), '') = ''
       and session_user::text <> 'authenticator'
     )
     and coalesce(auth.role(), '') <> 'service_role'
     and not coalesce(is_crm_team_member(), false) then
    raise exception 'permiso denegado' using errcode = '42501';
  end if;

  if p_id is null then
    return null;
  end if;

  while v_hops < 10 loop
    select m.keeper_id into v_next from crm_contact_merges m where m.removed_id = v_current;
    exit when not found;
    v_current := v_next;
    v_hops := v_hops + 1;
  end loop;

  return nullif(v_current, p_id);
end;
$$;

revoke all on function public.crm_contact_merged_into(uuid) from public, anon;
grant execute on function public.crm_contact_merged_into(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 8. Bulk dedup: merge every group that shares a WhatsApp key, then an
--    instagram_id, then a facebook_id, until none is left (at most 200
--    merges). Keeper = most crm_interactions, then oldest, then lowest id.
--    p_dry_run (the default) raises at the end so nothing persists; the
--    summary is in the error message. If two copies in a group disagree on
--    another identifier, crm_merge_contacts refuses ('los contactos tienen …
--    diferentes') and everything rolls back: resolve that pair by hand.
-- ---------------------------------------------------------------------------
create or replace function public.crm_merge_duplicate_contacts(p_dry_run boolean default true)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_group record;
  v_keeper uuid;
  v_other uuid;
  v_res jsonb;
  v_merges int := 0;
  v_limit_reached boolean := false;
  v_groups jsonb := '{"whatsapp": 0, "instagram": 0, "facebook": 0}'::jsonb;
  v_moved jsonb := '{}'::jsonb;
  v_dropped jsonb := '{}'::jsonb;
  v_pairs jsonb := '[]'::jsonb;
  v_remaining int;
  v_summary jsonb;
begin
  -- Direct connection or service role only.
  if not (
       coalesce(current_setting('request.jwt.claims', true), '') = ''
       and coalesce(current_setting('request.jwt.claim.role', true), '') = ''
       and session_user::text <> 'authenticator'
     )
     and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'permiso denegado' using errcode = '42501';
  end if;

  <<groups>>
  loop
    select g.kind, g.ids into v_group
      from (
        select 'whatsapp' as kind, 1 as prio, crm_whatsapp_key(c.whatsapp_phone) as k,
               array_agg(c.id order by c.id) as ids
          from crm_contacts c
         where crm_whatsapp_key(c.whatsapp_phone) is not null
         group by 3
        having count(*) > 1
        union all
        select 'instagram', 2, c.instagram_id, array_agg(c.id order by c.id)
          from crm_contacts c
         where c.instagram_id is not null and c.instagram_id <> ''
         group by 3
        having count(*) > 1
        union all
        select 'facebook', 3, c.facebook_id, array_agg(c.id order by c.id)
          from crm_contacts c
         where c.facebook_id is not null and c.facebook_id <> ''
         group by 3
        having count(*) > 1
      ) g
     order by g.prio, g.k
     limit 1;
    exit groups when not found;

    select c.id into v_keeper
      from crm_contacts c
     where c.id = any(v_group.ids)
     order by (select count(*) from crm_interactions i where i.contact_id = c.id) desc,
              c.created_at asc,
              c.id asc
     limit 1;

    foreach v_other in array v_group.ids loop
      continue when v_other = v_keeper;
      if v_merges >= 200 then
        v_limit_reached := true;
        exit groups;
      end if;

      v_res := crm_merge_contacts(v_keeper, v_other, 'bulk-dedup');
      v_merges := v_merges + 1;
      v_pairs := v_pairs || jsonb_build_array(jsonb_build_object(
        'kind', v_group.kind, 'keeper_id', v_keeper, 'removed_id', v_other
      ));

      select coalesce(jsonb_object_agg(s.key, s.total), '{}'::jsonb) into v_moved
        from (
          select e.key, sum(e.value::int) as total
            from (
              select * from jsonb_each_text(v_moved)
              union all
              select * from jsonb_each_text(coalesce(v_res -> 'moved_counts', '{}'::jsonb))
            ) e
           group by e.key
        ) s;
      select coalesce(jsonb_object_agg(s.key, s.total), '{}'::jsonb) into v_dropped
        from (
          select e.key, sum(e.value::int) as total
            from (
              select * from jsonb_each_text(v_dropped)
              union all
              select * from jsonb_each_text(coalesce(v_res -> 'dropped_counts', '{}'::jsonb))
            ) e
           group by e.key
        ) s;
    end loop;

    v_groups := jsonb_set(v_groups, array[v_group.kind],
                          to_jsonb((v_groups ->> v_group.kind)::int + 1));
  end loop;

  select
    (select count(*) from (
       select 1 from crm_contacts
        where crm_whatsapp_key(whatsapp_phone) is not null
        group by crm_whatsapp_key(whatsapp_phone) having count(*) > 1) w)
  + (select count(*) from (
       select 1 from crm_contacts
        where instagram_id is not null and instagram_id <> ''
        group by instagram_id having count(*) > 1) i)
  + (select count(*) from (
       select 1 from crm_contacts
        where facebook_id is not null and facebook_id <> ''
        group by facebook_id having count(*) > 1) f)
  into v_remaining;

  v_summary := jsonb_build_object(
    'dry_run', p_dry_run,
    'groups', v_groups,
    'contacts_removed', v_merges,
    'moved', v_moved,
    'dropped', v_dropped,
    'limit_reached', v_limit_reached,
    'remaining_groups', v_remaining,
    'merges', v_pairs
  );

  if p_dry_run then
    raise exception 'DRY RUN (rolled back): %', v_summary::text;
  end if;
  return v_summary;
end;
$$;

revoke all on function public.crm_merge_duplicate_contacts(boolean) from public, anon, authenticated;
grant execute on function public.crm_merge_duplicate_contacts(boolean) to service_role;
