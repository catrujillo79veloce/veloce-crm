-- ---------------------------------------------------------------------------
-- Who told us the contact's city.
--
-- crm_contacts.city is NOT NULL and every contact is created with "Medellin",
-- so the column alone says nothing: on 28-dic-2026 all 1.200 contacts read
-- "Medellin", including the ones who wrote from the Cali and Bogota ads.
-- city_source says when the value is real:
--   null       nobody confirmed it (the city is the default)
--   'customer' the customer said it in the chat (the bot saved it)
--   'form'     it came in a Meta lead form
--   'team'     someone typed it in the CRM
--
-- Additive: no row changes, and code from before this migration ignores it.
-- Apply it BEFORE publishing the code that reads it.
-- ---------------------------------------------------------------------------
alter table public.crm_contacts
  add column if not exists city_source text
  constraint crm_contacts_city_source_check
  check (city_source in ('customer', 'form', 'team'));

comment on column public.crm_contacts.city_source is
  'Who told us the city: customer | form | team. NULL = city is only the default.';
