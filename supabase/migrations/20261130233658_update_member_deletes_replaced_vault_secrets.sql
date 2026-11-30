-- update_member — delete the Vault secret a name / phone edit replaces.
--
-- Bug (PII leak): when the name or phone changed, update_member encrypted
-- the new value into a NEW Vault secret and repointed members.*_encrypted,
-- but never deleted the previous secret. The old plaintext stayed in Vault
-- forever, and its id stays referenced by earlier audit_log payloads
-- (member.created / member.updated store to_jsonb(row)). Consequences:
--   - saver PII history outlives the 2-year PII retention policy;
--   - anonymise_member (FR48) overwrites only the CURRENT secrets in place,
--     so an edited-then-anonymised saver stays re-identifiable by decrypting
--     the old ids found in the audit chain.
--
-- Fix (option B — new secret + delete old, same transaction):
--   - a changed value still gets a NEW secret, so the id change remains
--     visible in the audit chain (evidence that name/phone changed, without
--     the old value);
--   - the replaced secret is deleted right after the UPDATE succeeds, in
--     the same transaction (a failed UPDATE deletes nothing);
--   - the member row is locked (FOR UPDATE) before reading the current
--     secret ids, so two concurrent edits of the same member (offline
--     replay vs online edit) cannot both treat the same id as "old" and
--     orphan the secret created by the first one. The lock also serialises
--     the Story 8.6 idempotency check.
--   - defensive: a replaced id still referenced by any member row is kept.
--
-- Rebased from 20260515000009_update_member_event_id.sql. Same signature,
-- so CREATE OR REPLACE keeps the existing GRANT. Existing orphans are not
-- backfilled here: prod was purged of orphan secrets on 2026-11-30.
-- Contract tests: supabase/functions/_shared/
-- update-member-idempotent.contract.test.ts (Vault hygiene cases).

set check_function_bodies = off;

create or replace function public.update_member(
  p_id           uuid,
  p_name         text,
  p_phone_number text,
  p_daily_amount integer,
  p_event_id     uuid default null
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_collector_id      uuid;
  v_phone_clean       text;
  v_phone_hash        text;
  v_current_name      text;
  v_current_phone     text;
  v_old_name_secret   uuid;
  v_old_phone_secret  uuid;
  v_last_event_id     uuid;
  v_name_secret       uuid;
  v_phone_secret      uuid;
  v_rows_updated      integer;
begin
  v_collector_id := auth.uid();
  if v_collector_id is null then
    raise exception 'auth_required: caller is not authenticated' using errcode = '28000';
  end if;

  -- Lock the owner's row first: serialises concurrent edits of the same
  -- member so the "current secret ids" read below cannot go stale before
  -- the UPDATE. No row (unknown / not owned) → falls through to the
  -- not_found raise after the UPDATE, as before.
  select name_encrypted, phone_number_encrypted, last_event_id
    into v_old_name_secret, v_old_phone_secret, v_last_event_id
    from public.members
   where id = p_id
     and collector_id = v_collector_id
     for update;

  -- Story 8.6 — idempotent replay early-return. When the reconciler
  -- retries an offline edit whose first attempt already applied, the
  -- owner's last_event_id already equals p_event_id → skip entirely
  -- (no second UPDATE, no second member.updated audit row).
  if p_event_id is not null and v_last_event_id = p_event_id then
    return;
  end if;

  -- Defense-in-depth validation (mirrors create_member_with_cycle).
  if p_name is null or length(trim(p_name)) < 2 then
    raise exception 'invalid_name: must be at least 2 characters after trim' using errcode = '22000';
  end if;
  if length(trim(p_name)) > 80 then
    raise exception 'invalid_name: must be at most 80 characters' using errcode = '22000';
  end if;
  if p_daily_amount is null or p_daily_amount <= 0 then
    raise exception 'invalid_amount: daily_amount must be positive' using errcode = '22000';
  end if;
  if p_daily_amount > 100000 then
    raise exception 'invalid_amount: daily_amount must be at most 100000 FCFA' using errcode = '22000';
  end if;

  v_phone_clean := coalesce(trim(p_phone_number), '');

  -- Read current decrypted values via members_decrypted (security_invoker;
  -- combined with the explicit collector_id check it is safe).
  select md.name, md.phone_number
    into v_current_name, v_current_phone
    from public.members_decrypted md
   where md.id = p_id
     and md.collector_id = v_collector_id;

  -- Conditional re-encrypt — only when the plaintext actually changed.
  if v_current_name is null or trim(p_name) is distinct from v_current_name then
    v_name_secret := public.vault_encrypt(trim(p_name));
  end if;
  if v_current_phone is null or v_phone_clean is distinct from coalesce(v_current_phone, '') then
    v_phone_secret := public.vault_encrypt(v_phone_clean);
    v_phone_hash := case
      when v_phone_clean = '' then null
      else encode(
        extensions.digest(v_collector_id::text || ':' || v_phone_clean, 'sha256'),
        'hex'
      )
    end;
  end if;

  update public.members
     set name_encrypted         = coalesce(v_name_secret, name_encrypted),
         phone_number_encrypted = coalesce(v_phone_secret, phone_number_encrypted),
         phone_number_hash      = case
                                    when v_phone_secret is not null then v_phone_hash
                                    else phone_number_hash
                                  end,
         daily_amount           = p_daily_amount,
         -- Story 8.6 — record the reconciled event id (NULL on the online
         -- path leaves the column untouched).
         last_event_id          = coalesce(p_event_id, last_event_id),
         updated_at             = now()
   where id = p_id
     and collector_id = v_collector_id;

  get diagnostics v_rows_updated = row_count;
  if v_rows_updated = 0 then
    raise exception 'not_found: member % does not exist or is not owned by caller', p_id
      using errcode = 'P0002';
  end if;

  -- Delete the secrets this edit replaced (same transaction as the UPDATE).
  -- Kept if, defensively, any member row still points at it.
  delete from vault.secrets s
   where s.id in (
           case when v_name_secret  is not null then v_old_name_secret  end,
           case when v_phone_secret is not null then v_old_phone_secret end
         )
     and not exists (
           select 1 from public.members m
            where s.id in (m.name_encrypted, m.phone_number_encrypted)
         );
end;
$$;

comment on function public.update_member(uuid, text, text, integer, uuid) is
  'Atomic member edit (Story 2.5 / FR10). Story 8.6 adds optional p_event_id for idempotent reconciler replay: when provided and the owner''s members.last_event_id already equals it, the RPC returns early WITHOUT a second UPDATE or member.updated audit row. Re-encrypts name/phone only when plaintext changed, and deletes the replaced Vault secret in the same transaction (no PII history left behind; the member row is locked FOR UPDATE first). Raises 28000 (unauthorized), 22000 (validation), P0002 (not_found), 23505 (duplicate_phone).';
