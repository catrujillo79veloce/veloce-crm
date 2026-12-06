-- ---------------------------------------------------------------------------
-- 006 — Operator alerts, so a WhatsApp reply to an alert reaches the customer
--
-- Context: the CRM pings the operator on WhatsApp when a customer writes, when
-- a lead is hot, and when the bot needs a human. Answering used to mean
-- opening the CRM. This table maps each ping (by its WhatsApp message id) to
-- the contact it was about, so the operator can simply reply to the ping and
-- the webhook forwards the text to that customer.
-- ---------------------------------------------------------------------------

create table if not exists public.crm_admin_alerts (
  wa_message_id text primary key,
  contact_id uuid not null references public.crm_contacts(id) on delete cascade,
  channel text not null check (channel in ('whatsapp', 'instagram', 'facebook')),
  kind text not null default 'message' check (kind in ('message', 'hot', 'advisor')),
  created_at timestamptz not null default now()
);

-- "Did we already ask for an asesor for this contact recently?"
create index if not exists crm_admin_alerts_contact_kind_idx
  on public.crm_admin_alerts (contact_id, kind, created_at desc);

-- Only the service role (webhooks) touches this table.
alter table public.crm_admin_alerts enable row level security;
