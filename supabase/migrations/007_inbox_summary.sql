-- Inbox list and unread badge computed in SQL.
--
-- The inbox used to download the latest 2,000 interactions (every column) and
-- group them in JavaScript on every poll, with the row-level-security helper
-- evaluated per row. These functions return one row per conversation instead.
--
-- SECURITY DEFINER with an explicit team-membership gate: the caller must be an
-- active CRM team member (same rule as the table policies), checked once.

create or replace function public.crm_inbox_conversations(p_limit int default 300)
returns table (contact jsonb, last_interaction jsonb, unread_count int)
language sql
stable
security definer
set search_path = public
as $$
  with last_msg as (
    select distinct on (i.contact_id) i.*
    from crm_interactions i
    where i.type in ('whatsapp_message', 'facebook_message', 'instagram_message')
      and i.contact_id is not null
    order by i.contact_id, i.occurred_at desc
  ),
  top as (
    select * from last_msg order by occurred_at desc limit greatest(1, least(p_limit, 1000))
  )
  select
    jsonb_build_object(
      'id', c.id, 'first_name', c.first_name, 'last_name', c.last_name,
      'email', c.email, 'phone', c.phone, 'whatsapp_phone', c.whatsapp_phone,
      'facebook_id', c.facebook_id, 'instagram_id', c.instagram_id,
      'source', c.source, 'avatar_url', c.avatar_url, 'status', c.status,
      'ai_enabled', c.ai_enabled, 'ai_paused_at', c.ai_paused_at,
      'assigned_to', c.assigned_to, 'inbox_read_at', c.inbox_read_at
    ),
    to_jsonb(t.*),
    (
      select count(*)::int
      from crm_interactions u
      where u.contact_id = c.id
        and u.direction = 'inbound'
        and u.type in ('whatsapp_message', 'facebook_message', 'instagram_message')
        and (c.inbox_read_at is null or u.occurred_at > c.inbox_read_at)
    )
  from top t
  join crm_contacts c on c.id = t.contact_id
  where (select is_crm_team_member())
  order by t.occurred_at desc
$$;

create or replace function public.crm_inbox_unread_count()
returns int
language sql
stable
security definer
set search_path = public
as $$
  select count(*)::int
  from crm_contacts c
  where (select is_crm_team_member())
    and exists (
      select 1
      from crm_interactions u
      where u.contact_id = c.id
        and u.direction = 'inbound'
        and u.type in ('whatsapp_message', 'facebook_message', 'instagram_message')
        and (c.inbox_read_at is null or u.occurred_at > c.inbox_read_at)
    )
$$;

revoke all on function public.crm_inbox_conversations(int) from public, anon;
revoke all on function public.crm_inbox_unread_count() from public, anon;
grant execute on function public.crm_inbox_conversations(int) to authenticated;
grant execute on function public.crm_inbox_unread_count() to authenticated;

-- Contact lookups done on every Instagram / Facebook webhook.
create index if not exists idx_crm_contacts_instagram_id
  on public.crm_contacts (instagram_id) where instagram_id is not null;
create index if not exists idx_crm_contacts_facebook_id
  on public.crm_contacts (facebook_id) where facebook_id is not null;
