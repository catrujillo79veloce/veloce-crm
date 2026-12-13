// ---------------------------------------------------------------------------
// The WhatsApp identity key, case by case: address → key (null = the row is
// not indexed). One table for both twins:
//   - SQL: crm_whatsapp_key (supabase/migrations/008_contact_dedup.sql),
//     checked by supabase/tests/contact_dedup.sql, which repeats this table
//     between its "whatsapp-key-cases" markers;
//   - TypeScript: whatsappKey (lib/contacts/identity.ts), checked by its tests.
// whatsapp-key-cases.test.ts fails when the SQL copy drifts from this one.
// Numbers and ids are made up.
// ---------------------------------------------------------------------------

export const WHATSAPP_KEY_CASES: ReadonlyArray<readonly [string | null, string | null]> = [
  // One Colombian mobile, every way it is written.
  ["+573001112233", "573001112233"],
  ["573001112233", "573001112233"],
  ["3001112233", "573001112233"],
  ["+57 300 111 2233", "573001112233"],
  ["(300) 111-2233", "573001112233"],
  [" +57-300-111-2233 ", "573001112233"],
  // A phone outside Colombia: its digits, with or without "+".
  ["5215512345678", "5215512345678"],
  ["+5215512345678", "5215512345678"],
  ["+1 305 555 0100", "13055550100"],
  // Only 10 digits starting with 3 get the country code.
  ["6041234567", "6041234567"],
  ["30011122334", "30011122334"],
  ["300111223", "300111223"],
  // A user id with 16+ digits and the digits-only form it was once stored as.
  ["CO.3312345678904523", "3312345678904523"],
  ["3312345678904523", "3312345678904523"],
  [" CO.3312345678904523 ", "3312345678904523"],
  ["US.ENT.11815799212886844830", "11815799212886844830"],
  // Not a user id (lower-case prefix): digits, like any other text.
  ["co.3312345678904523", "3312345678904523"],
  // Any other user id is its own key: letters are kept, never a phone's key.
  ["CO.ENT.AB12", "CO.ENT.AB12"],
  ["CO.XY12", "CO.XY12"],
  ["CO.ab12", "CO.ab12"],
  ["CO.3000000008", "CO.3000000008"],
  ["CO.123456789012345", "CO.123456789012345"],
  // Only the digits 0-9 count (fullwidth and Arabic-Indic digits do not).
  ["+57 ３００ 000 0008", "570000008"],
  ["３００１１１２２３３", null],
  ["٣٠٠١١١٢٢٣٣", null],
  // Nothing to key on.
  [null, null],
  ["", null],
  ["   ", null],
  ["+", null],
  ["CO.", null],
  ["sin número", null],
  ["--", null],
]
