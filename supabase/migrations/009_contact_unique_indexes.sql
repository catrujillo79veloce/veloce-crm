-- Merge the existing duplicate contacts and forbid new ones. This one CHANGES
-- DATA (deletes the duplicate rows after moving their history to the keeper,
-- see crm_merge_contacts in 008); run it only with the owner's yes.
--
-- Prerequisites:
--   * 008_contact_dedup.sql applied (it also needs the owner's yes).
--   * The webhook and form code that handles 23505/23503 already deployed
--     (parts 2 and 3). Without part 2, once these indexes exist, a message
--     that loses a creation race is lost. Without part 3
--     (app/actions/contacts.ts), creating or editing a contact with a
--     WhatsApp / Instagram / Facebook another contact has shows Postgres's
--     English error ('duplicate key value violates unique constraint …').
--   * Preview first: select crm_merge_duplicate_contacts(true);  (always rolls back)
--     If two copies in a group disagree on another identifier, the merge
--     stops with 'los contactos tienen … diferentes' and nothing changes:
--     resolve that pair by hand before running this.
--
-- One transaction: merge and index creation must not leave a gap in which a
-- new duplicate slips in (Instagram delivers events twice). The table lock
-- blocks contact writes for the ~1.5 s this takes (measured: 1.3 s of merges, 30 ms of indexes);
-- webhooks wait and go on. No CONCURRENTLY: it cannot run in a transaction,
-- and a duplicate created meanwhile would leave an invalid index behind.
--
-- Rollback (if ever needed): drop the three indexes. Rolling the code back to a
-- version without the 23505 handling while the indexes exist loses messages.

begin;

set local lock_timeout = '5s';

lock table public.crm_contacts in share row exclusive mode;

select public.crm_merge_duplicate_contacts(false);

create unique index if not exists crm_contacts_whatsapp_key_unique
  on public.crm_contacts (public.crm_whatsapp_key(whatsapp_phone))
  where public.crm_whatsapp_key(whatsapp_phone) is not null;

create unique index if not exists crm_contacts_instagram_id_unique
  on public.crm_contacts (instagram_id)
  where instagram_id is not null and instagram_id <> '';

create unique index if not exists crm_contacts_facebook_id_unique
  on public.crm_contacts (facebook_id)
  where facebook_id is not null and facebook_id <> '';

commit;
