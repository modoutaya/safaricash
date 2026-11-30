// Story 6.1 — enqueue_sms_on_transaction trigger contract tests.
//
// Asserts:
//   1. First commit for a member with phone → sms_queue row with
//      template_key='first_receipt', retry_count=0, next_retry_at NULL,
//      abandoned_at NULL.
//   2. Second commit for same member → template_key='subsequent_receipt'.
//   3. Member without phone → no sms_queue row.
//   4. CHECK constraint — direct UPDATE template_key to invalid value
//      → sqlstate 23514.
//   5. CHECK constraint — direct INSERT retry_count = -1 → 23514.
//   6. first_receipt picker ignores never-delivered rows: a prior SMS row
//      in status 'abandoned' / 'failed' does NOT consume the saver's
//      first_receipt (the only template carrying the "not a bank" notice
//      + STOP opt-out); 'sent' / 'delivered' do.

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { createClient } from "jsr:@supabase/supabase-js@2";

import { cleanup, seedCollector, seedMemberWithCycle } from "./test-fixtures.ts";

function envOrSkip(): { url: string; anonKey: string; serviceKey: string } | null {
  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anonKey || !serviceKey) return null;
  return { url, anonKey, serviceKey };
}

const env = envOrSkip();

Deno.test({
  name: "sms-dispatch trigger (6.1) — skip when env not set",
  ignore: !!env,
  fn: () => {
    console.log("Skip — Supabase env not set.");
  },
});

if (env) {
  const service = createClient(env.url, env.serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const denoOpts = { sanitizeResources: false, sanitizeOps: false };

  Deno.test({
    name: "first commit → template_key='first_receipt' + retry_count=0 + next_retry_at NULL",
    ...denoOpts,
    fn: async () => {
      const anon = createClient(env.url, env.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const c = await seedCollector(service, anon, "tk1");
      try {
        const userClient = createClient(env.url, env.anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${c.jwt}` } },
        });
        const { memberId, cycleId } = await seedMemberWithCycle(userClient, service, c.userId);

        const { data: txId, error: rpcErr } = await userClient.rpc("record_contribution", {
          p_member_id: memberId,
          p_cycle_id: cycleId,
          p_amount: 500,
          p_cycle_day: 1,
        });
        assertEquals(rpcErr, null);

        const { data: row } = await service
          .from("sms_queue")
          .select("template_key, retry_count, next_retry_at, abandoned_at, status, body")
          .eq("transaction_id", txId)
          .single();

        assertEquals(row?.template_key, "first_receipt");
        assertEquals(row?.retry_count, 0);
        assertEquals(row?.next_retry_at, null);
        assertEquals(row?.abandoned_at, null);
        assertEquals(row?.status, "queued");
        // Story 6.3 — body is now the rendered template (no longer the
        // STUB literal '[STUB] Transaction enregistrée').
        assertStringIncludes(row?.body ?? "", "SafariCash");
      } finally {
        await cleanup(service, c);
      }
    },
  });

  Deno.test({
    name: "second commit for same member → template_key='subsequent_receipt'",
    ...denoOpts,
    fn: async () => {
      const anon = createClient(env.url, env.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const c = await seedCollector(service, anon, "tk2");
      try {
        const userClient = createClient(env.url, env.anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${c.jwt}` } },
        });
        const { memberId, cycleId } = await seedMemberWithCycle(userClient, service, c.userId);

        // First commit.
        await userClient.rpc("record_contribution", {
          p_member_id: memberId,
          p_cycle_id: cycleId,
          p_amount: 500,
          p_cycle_day: 1,
        });

        // Second commit.
        const { data: tx2Id } = await userClient.rpc("record_contribution", {
          p_member_id: memberId,
          p_cycle_id: cycleId,
          p_amount: 500,
          p_cycle_day: 2,
        });

        const { data: row2 } = await service
          .from("sms_queue")
          .select("template_key")
          .eq("transaction_id", tx2Id)
          .single();
        assertEquals(row2?.template_key, "subsequent_receipt");
      } finally {
        await cleanup(service, c);
      }
    },
  });

  Deno.test({
    name: "member without phone → no sms_queue row",
    ...denoOpts,
    fn: async () => {
      const anon = createClient(env.url, env.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const c = await seedCollector(service, anon, "tk3");
      try {
        const userClient = createClient(env.url, env.anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${c.jwt}` } },
        });
        const { memberId, cycleId } = await seedMemberWithCycle(userClient, service, c.userId, "");

        const { data: txId } = await userClient.rpc("record_contribution", {
          p_member_id: memberId,
          p_cycle_id: cycleId,
          p_amount: 500,
          p_cycle_day: 1,
        });

        const { count } = await service
          .from("sms_queue")
          .select("id", { count: "exact", head: true })
          .eq("transaction_id", txId);
        assertEquals(count, 0);
      } finally {
        await cleanup(service, c);
      }
    },
  });

  Deno.test({
    name: "CHECK constraint — direct UPDATE template_key='invalid' → 23514",
    ...denoOpts,
    fn: async () => {
      const anon = createClient(env.url, env.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const c = await seedCollector(service, anon, "tk4");
      try {
        const userClient = createClient(env.url, env.anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${c.jwt}` } },
        });
        const { memberId, cycleId } = await seedMemberWithCycle(userClient, service, c.userId);
        const { data: txId } = await userClient.rpc("record_contribution", {
          p_member_id: memberId,
          p_cycle_id: cycleId,
          p_amount: 500,
          p_cycle_day: 1,
        });

        const { error: updateErr } = await service
          .from("sms_queue")
          .update({ template_key: "invalid_template" })
          .eq("transaction_id", txId);
        assert(updateErr !== null);
        assertEquals(updateErr?.code, "23514");
        assertStringIncludes(updateErr?.message ?? "", "sms_queue_template_key_chk");
      } finally {
        await cleanup(service, c);
      }
    },
  });

  Deno.test({
    name: "CHECK constraint — retry_count = -1 → 23514",
    ...denoOpts,
    fn: async () => {
      const anon = createClient(env.url, env.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const c = await seedCollector(service, anon, "tk5");
      try {
        const userClient = createClient(env.url, env.anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${c.jwt}` } },
        });
        const { memberId, cycleId } = await seedMemberWithCycle(userClient, service, c.userId);
        const { data: txId } = await userClient.rpc("record_contribution", {
          p_member_id: memberId,
          p_cycle_id: cycleId,
          p_amount: 500,
          p_cycle_day: 1,
        });

        const { error: updateErr } = await service
          .from("sms_queue")
          .update({ retry_count: -1 })
          .eq("transaction_id", txId);
        assert(updateErr !== null);
        assertEquals(updateErr?.code, "23514");
      } finally {
        await cleanup(service, c);
      }
    },
  });

  Deno.test({
    name: "Story 6.5 — sms_opt_out=true short-circuits the trigger (no sms_queue row)",
    ...denoOpts,
    fn: async () => {
      const anon = createClient(env.url, env.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const c = await seedCollector(service, anon, "tk6");
      try {
        const userClient = createClient(env.url, env.anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${c.jwt}` } },
        });
        const { memberId, cycleId } = await seedMemberWithCycle(userClient, service, c.userId);

        // Flip sms_opt_out=true via direct service-role UPDATE.
        await service.from("members").update({ sms_opt_out: true }).eq("id", memberId);

        const { data: txId, error: rpcErr } = await userClient.rpc("record_contribution", {
          p_member_id: memberId,
          p_cycle_id: cycleId,
          p_amount: 500,
          p_cycle_day: 1,
        });
        assertEquals(rpcErr, null);

        // The trigger fires AFTER INSERT but short-circuits — no sms_queue row.
        const { count } = await service
          .from("sms_queue")
          .select("id", { count: "exact", head: true })
          .eq("transaction_id", txId);
        assertEquals(count, 0);
      } finally {
        await cleanup(service, c);
      }
    },
  });

  Deno.test({
    name: "Story 6.8 — whatsapp_opt_in=false (default) → exactly one channel='sms' row",
    ...denoOpts,
    fn: async () => {
      const anon = createClient(env.url, env.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const c = await seedCollector(service, anon, "tk8");
      try {
        const userClient = createClient(env.url, env.anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${c.jwt}` } },
        });
        const { memberId, cycleId } = await seedMemberWithCycle(userClient, service, c.userId);
        const { data: txId } = await userClient.rpc("record_contribution", {
          p_member_id: memberId,
          p_cycle_id: cycleId,
          p_amount: 500,
          p_cycle_day: 1,
        });

        const { data: rows } = await service
          .from("sms_queue")
          .select("channel")
          .eq("transaction_id", txId);
        assertEquals((rows ?? []).length, 1);
        assertEquals(rows![0]!.channel, "sms");
      } finally {
        await cleanup(service, c);
      }
    },
  });

  Deno.test({
    name: "Story 6.8 — whatsapp_opt_in=true → an sms row + a whatsapp row for the receipt",
    ...denoOpts,
    fn: async () => {
      const anon = createClient(env.url, env.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const c = await seedCollector(service, anon, "tk9");
      try {
        const userClient = createClient(env.url, env.anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${c.jwt}` } },
        });
        const { memberId, cycleId } = await seedMemberWithCycle(userClient, service, c.userId);
        await service.from("members").update({ whatsapp_opt_in: true }).eq("id", memberId);

        const { data: txId } = await userClient.rpc("record_contribution", {
          p_member_id: memberId,
          p_cycle_id: cycleId,
          p_amount: 500,
          p_cycle_day: 1,
        });

        const { data: rows } = await service
          .from("sms_queue")
          .select("channel, status, template_key")
          .eq("transaction_id", txId);
        const channels = (rows ?? []).map((r) => r.channel).sort();
        assertEquals(channels, ["sms", "whatsapp"]);
        // Both rows are queued, same template + body.
        for (const r of rows ?? []) {
          assertEquals(r.status, "queued");
          assertEquals(r.template_key, "first_receipt");
        }
      } finally {
        await cleanup(service, c);
      }
    },
  });

  Deno.test({
    name: "Story 6.8 — sms_opt_out + whatsapp_opt_in → only the channel='whatsapp' row",
    ...denoOpts,
    fn: async () => {
      const anon = createClient(env.url, env.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const c = await seedCollector(service, anon, "tk10");
      try {
        const userClient = createClient(env.url, env.anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${c.jwt}` } },
        });
        const { memberId, cycleId } = await seedMemberWithCycle(userClient, service, c.userId);
        // Opted out of SMS but in to WhatsApp — the two consents are independent.
        await service
          .from("members")
          .update({ sms_opt_out: true, whatsapp_opt_in: true })
          .eq("id", memberId);

        const { data: txId } = await userClient.rpc("record_contribution", {
          p_member_id: memberId,
          p_cycle_id: cycleId,
          p_amount: 500,
          p_cycle_day: 1,
        });

        const { data: rows } = await service
          .from("sms_queue")
          .select("channel")
          .eq("transaction_id", txId);
        assertEquals((rows ?? []).length, 1);
        assertEquals(rows![0]!.channel, "whatsapp");
      } finally {
        await cleanup(service, c);
      }
    },
  });

  // A prior SMS that never reached the saver (abandoned: undone transaction,
  // opt-out, anonymisation, 24h give-up, or a pre-activation backlog purge;
  // failed: permanent provider rejection) must not consume first_receipt.
  // 'queued' keeps counting (covered by the "second commit" test above) so a
  // burst of offline-replayed contributions yields a single first_receipt.
  const priorStatusCases: Array<{
    tag: string;
    priorStatus: "abandoned" | "failed" | "sent" | "delivered";
    expected: "first_receipt" | "subsequent_receipt";
  }> = [
    { tag: "tk11", priorStatus: "abandoned", expected: "first_receipt" },
    { tag: "tk12", priorStatus: "failed", expected: "first_receipt" },
    { tag: "tk13", priorStatus: "sent", expected: "subsequent_receipt" },
    { tag: "tk14", priorStatus: "delivered", expected: "subsequent_receipt" },
  ];

  for (const { tag, priorStatus, expected } of priorStatusCases) {
    Deno.test({
      name: `prior SMS row status='${priorStatus}' → next receipt template_key='${expected}'`,
      ...denoOpts,
      fn: async () => {
        const anon = createClient(env.url, env.anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const c = await seedCollector(service, anon, tag);
        try {
          const userClient = createClient(env.url, env.anonKey, {
            auth: { persistSession: false, autoRefreshToken: false },
            global: { headers: { Authorization: `Bearer ${c.jwt}` } },
          });
          const { memberId, cycleId } = await seedMemberWithCycle(userClient, service, c.userId);

          const { data: tx1Id, error: err1 } = await userClient.rpc("record_contribution", {
            p_member_id: memberId,
            p_cycle_id: cycleId,
            p_amount: 500,
            p_cycle_day: 1,
          });
          assertEquals(err1, null);

          const { error: updErr } = await service
            .from("sms_queue")
            .update({ status: priorStatus })
            .eq("transaction_id", tx1Id)
            .eq("channel", "sms");
          assertEquals(updErr, null);

          const { data: tx2Id, error: err2 } = await userClient.rpc("record_contribution", {
            p_member_id: memberId,
            p_cycle_id: cycleId,
            p_amount: 500,
            p_cycle_day: 2,
          });
          assertEquals(err2, null);

          const { data: row2 } = await service
            .from("sms_queue")
            .select("template_key")
            .eq("transaction_id", tx2Id)
            .eq("channel", "sms")
            .single();
          assertEquals(row2?.template_key, expected);
        } finally {
          await cleanup(service, c);
        }
      },
    });
  }
}
