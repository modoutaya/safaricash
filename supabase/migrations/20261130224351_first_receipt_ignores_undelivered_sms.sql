-- enqueue_sms_on_transaction() — the first_receipt picker ignores SMS rows
-- that never reached the saver.
--
-- Bug: the picker counted EVERY prior channel='sms' row of the saver,
-- whatever its status. A row that was never delivered still consumed the
-- saver's first_receipt — the only template carrying the "SafariCash est un
-- journal d'epargne et non une banque" notice + the STOP opt-out
-- instruction. So the first SMS a saver actually received could be a
-- subsequent_receipt with neither. Concrete paths:
--   - status='abandoned': transaction undone before send (undo_transaction),
--     SMS opt-out / anonymisation cancelling queued rows, the worker's 24h
--     give-up, or an operator purging a stale backlog before SMS activation
--     (prod SMS are not activated yet; rows pile up as 'queued').
--   - status='failed': permanent provider rejection (4xx).
--
-- Fix: count only rows that were or still will be delivered —
-- status NOT IN ('abandoned', 'failed'). 'queued' keeps counting on
-- purpose: a burst of offline-replayed contributions is enqueued before any
-- send, and must still yield a single first_receipt.
--
-- Rebased from the current definition (20260517093323); only the prior-count
-- query changes. Contract tests: supabase/functions/_shared/
-- sms-dispatch-trigger.contract.test.ts (prior-status cases).

create or replace function public.enqueue_sms_on_transaction()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_phone           text;
  v_template_key    text;
  v_prior_count     int;
  v_sms_opt_out     boolean;
  v_whatsapp_opt_in boolean;
begin
  -- Story 7.4 — 'settlement' joins the allow-list so the settlement
  -- transaction inserted by commit_cycle_settlement fires this trigger.
  if new.kind not in ('contribution', 'rattrapage', 'advance', 'settlement') then
    return null;
  end if;

  -- Read the saver's decrypted phone + BOTH delivery preferences in one
  -- row read. Story 6.8 — sms_opt_out no longer early-returns the trigger;
  -- it gates only the SMS row below, so a saver opted out of SMS but in to
  -- WhatsApp still gets the whatsapp row.
  select coalesce(public.vault_decrypt(phone_number_encrypted), ''),
         sms_opt_out, whatsapp_opt_in
    into v_phone, v_sms_opt_out, v_whatsapp_opt_in
    from public.members
   where id = new.member_id;

  -- Skip entirely when the saver has no phone on file (cash-only path) —
  -- both SMS and WhatsApp are addressed by the E.164 phone number.
  if v_phone is null or trim(v_phone) = '' then
    return null;
  end if;

  -- Story 7.4 — kind='settlement' forces template_key='settlement'
  -- regardless of prior SMS count. Otherwise the pre-Story-7.4 picker:
  -- first_receipt for the saver's first receipt, subsequent_receipt after.
  if new.kind = 'settlement' then
    v_template_key := 'settlement';
  else
    -- Count only channel='sms' rows: the picker decides first_receipt vs
    -- subsequent_receipt by whether the saver has had an SMS receipt before
    -- (a WhatsApp-only history must not consume the saver's first SMS).
    -- Rows that never reached the saver ('abandoned', 'failed') do not
    -- count; 'queued' does, so an offline-replay burst gets ONE first_receipt.
    select count(*)
      into v_prior_count
      from public.sms_queue sq
      join public.transactions t on t.id = sq.transaction_id
     where t.member_id = new.member_id
       and sq.channel = 'sms'
       and sq.status not in ('abandoned', 'failed');

    v_template_key := case when v_prior_count = 0 then 'first_receipt' else 'subsequent_receipt' end;
  end if;

  -- The SMS row — unless the saver has opted out of SMS (Story 6.5).
  if not v_sms_opt_out then
    insert into public.sms_queue (
      collector_id, transaction_id, recipient_phone, body, status,
      template_key, retry_count, channel
    ) values (
      new.collector_id,
      new.id,
      v_phone,
      public.format_sms_body(v_template_key, new.id),
      'queued',
      v_template_key,
      0,
      'sms'
    );
  end if;

  -- Story 6.8 — the WhatsApp sibling row, when the saver has opted in.
  -- Independent of sms_opt_out (whatsapp_opt_in is its own consent). The
  -- worker is the provisioning gate: if WhatsApp is not provisioned it
  -- silently abandons this row.
  if v_whatsapp_opt_in then
    insert into public.sms_queue (
      collector_id, transaction_id, recipient_phone, body, status,
      template_key, retry_count, channel
    ) values (
      new.collector_id,
      new.id,
      v_phone,
      public.format_sms_body(v_template_key, new.id),
      'queued',
      v_template_key,
      0,
      'whatsapp'
    );
  end if;

  return null;
end;
$function$;

comment on function public.enqueue_sms_on_transaction() is
  'AFTER INSERT trigger on public.transactions. Enqueues a channel=sms sms_queue row (unless members.sms_opt_out) + a channel=whatsapp sibling row (when members.whatsapp_opt_in). Story 6.8: the sms_opt_out check gates only the SMS row, not the whole trigger. first_receipt vs subsequent_receipt counts prior channel=sms rows excluding status abandoned/failed (never delivered).';
