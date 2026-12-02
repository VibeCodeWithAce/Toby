import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryDb } from "../db/db.js";
import { ensureUser, jobSummary } from "../engine/jobs.js";
import { converse, loadHistory, saveMessage, systemPrompt, type Block, type Llm } from "./brain.js";
import { runTool, type ToolContext } from "./tools.js";

const WALLET = "0x527e4e91b2ba81559b4d1165bec844737ed8ade9";

function setup() {
  const db = memoryDb();
  const userId = ensureUser(db, "111", "Toby");
  const ctx: ToolContext = { db, userId, botUsername: "TobysAgentBot", actions: [] };
  return { db, userId, ctx };
}

/** A fake model that plays back a fixed list of turns, recording what it was sent. */
function scripted(turns: Block[][]): Llm & { seen: unknown[] } {
  const seen: unknown[] = [];
  let i = 0;
  return {
    seen,
    async create(req) {
      seen.push(structuredClone(req.messages));
      const content = turns[i++] ?? [{ type: "text", text: "(script ended)" }];
      return { content, stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn" };
    },
  };
}

test("a casual message becomes a job with a team member and the gaps to ask about", async () => {
  const { db, userId } = setup();
  const llm = scripted([
    [{ type: "tool_use", id: "t1", name: "create_job", input: { client_name: "Brand X", budget_usd: "1500", title: "Campaign" } }],
    [{ type: "tool_use", id: "t2", name: "add_team_member", input: { job_id: 1, name: "Ada", amount: "60000", amount_currency: "naira", role: "graphics" } }],
    [{ type: "text", text: "Job set up. Should I pay Ada in naira?" }],
  ]);
  const r = await converse({ db, llm, chatId: "c1", userId, text: "Got a $1500 job from Brand X. Ada does graphics for 60k naira", today: "2026-11-28" });
  assert.equal(r.reply, "Job set up. Should I pay Ada in naira?");
  assert.deepEqual(r.actions, []);
  const s = jobSummary(db, 1);
  assert.equal(s.job.client_name, "Brand X");
  assert.equal(s.obligations[0]!.name, "Ada");
  assert.equal(s.obligations[0]!.currency, "CNGN");
  assert.equal(s.obligations[0]!.collab_currency, null, "currency preference is not set from the amount's currency");
  // The tool result the model saw lists what's still missing.
  const lastSeen = JSON.stringify(llm.seen[2]);
  assert.match(lastSeen, /Ada's wallet address/);
  assert.match(lastSeen, /naira \(cNGN\) or USD₮/);
});

test("currency is refused without the manager's own words", async () => {
  const { ctx } = setup();
  await runTool(ctx, "create_job", { client_name: "Brand X", budget_usd: "100" });
  await runTool(ctx, "add_team_member", { job_id: 1, name: "Ada", amount: "2000", amount_currency: "naira" });
  await assert.rejects(() => runTool(ctx, "set_payee_details", { name: "Ada", currency: "naira" }), /manager's own words/);
  const ok = await runTool(ctx, "set_payee_details", { name: "Ada", currency: "naira", currency_evidence: "yes pay her in naira", wallet: WALLET }) as {
    currency: string;
  };
  assert.equal(ok.currency, "naira (cNGN)");
});

test("the AI can only request approvals and payments; nothing happens until a button", async () => {
  const { db, ctx } = setup();
  await runTool(ctx, "create_job", { client_name: "Brand X", budget_usd: "100" });
  await runTool(ctx, "add_team_member", { job_id: 1, name: "Ada", amount: "2000", amount_currency: "naira" });
  await runTool(ctx, "set_payee_details", { name: "Ada", currency: "naira", currency_evidence: "naira", wallet: WALLET });

  // Can't ask to approve the job while Ada isn't approved yet.
  const early = await runTool(ctx, "request_approval", { kind: "job_rules", job_id: 1 }) as { cannot_ask_yet: string[] };
  assert.ok(early.cannot_ask_yet.some((g) => g.includes("approval to add Ada")));

  await runTool(ctx, "request_approval", { kind: "payee", name: "Ada" });
  assert.equal(ctx.actions[0]!.kind, "approve_payees");
  const ada = db.prepare("SELECT approved_by_manager FROM collaborators WHERE name = 'Ada'").get() as { approved_by_manager: number };
  assert.equal(ada.approved_by_manager, 0, "requesting is not approving");

  // Unknown tools (e.g. an invented "send_money") don't exist.
  await assert.rejects(() => runTool(ctx, "send_money", { to: WALLET }), /Unknown tool/);
});

test("prepare_payouts holds until rules are approved and the client has paid, then offers a Pay button", async () => {
  const { db, ctx } = setup();
  await runTool(ctx, "create_job", { client_name: "Brand X", budget_usd: "100" });
  await runTool(ctx, "add_team_member", { job_id: 1, name: "Tunde", amount: "20", amount_currency: "usd" });
  await runTool(ctx, "set_payee_details", { name: "Tunde", currency: "usd", currency_evidence: "Tunde wants dollars", wallet: WALLET });
  db.prepare("UPDATE collaborators SET approved_by_manager = 1").run(); // Toby tapped Approve

  const held = await runTool(ctx, "prepare_payouts", { job_id: 1 }) as { held: { because: string }[]; button_shown: boolean };
  assert.equal(held.button_shown, false);
  assert.match(held.held[0]!.because, /rules/);

  (await import("../engine/jobs.js")).approveRules(db, 1); // Toby tapped Approve rules
  const paid = await runTool(ctx, "record_client_payment", { amount_usd: "100" }) as { matched: boolean; payouts_ready: number };
  assert.equal(paid.matched, true);
  assert.equal(paid.payouts_ready, 1);

  const ready = await runTool(ctx, "prepare_payouts", { job_id: 1 }) as { ready: unknown[]; button_shown: boolean };
  assert.equal(ready.button_shown, true);
  assert.equal(ctx.actions.at(-1)!.kind, "pay");
});

test("a manager can't touch another manager's job", async () => {
  const { db, ctx } = setup();
  await runTool(ctx, "create_job", { client_name: "Brand X", budget_usd: "100" });
  const other: ToolContext = { db, userId: ensureUser(db, "222"), actions: [] };
  await assert.rejects(() => runTool(other, "job_status", { job_id: 1 }), /don't have a job/);
  await assert.rejects(() => runTool(other, "add_team_member", { job_id: 1, name: "X", amount: "1", amount_currency: "usd" }), /don't have a job/);
});

test("tool errors go back to the model instead of crashing the chat", async () => {
  const { db, userId } = setup();
  const llm = scripted([
    [{ type: "tool_use", id: "t1", name: "job_status", input: { job_id: 99 } }],
    [{ type: "text", text: "I can't find that job." }],
  ]);
  const r = await converse({ db, llm, chatId: "c1", userId, text: "how's job 99?" });
  assert.equal(r.reply, "I can't find that job.");
  assert.match(JSON.stringify(llm.seen[1]), /"is_error":true/);
});

test("history survives restarts, merges events, and drops an unanswered tool call", async () => {
  const { db } = setup();
  saveMessage(db, "c1", { role: "user", content: "hi" });
  saveMessage(db, "c1", { role: "assistant", content: [{ type: "tool_use", id: "x", name: "list_jobs", input: {} }] });
  // crash: no tool_result saved
  saveMessage(db, "c1", { role: "user", content: "[event] Manager tapped Approve" });
  saveMessage(db, "c1", { role: "user", content: "and now?" });
  const h = loadHistory(db, "c1");
  assert.deepEqual(
    h.map((m) => m.role),
    ["user", "assistant", "user"],
  );
  assert.ok(!JSON.stringify(h).includes("tool_use"));
});

test("thinking blocks are never replayed from history (they're bound to one request)", async () => {
  const { db } = setup();
  saveMessage(db, "c2", { role: "user", content: "hi" });
  saveMessage(db, "c2", {
    role: "assistant",
    content: [{ type: "thinking", thinking: "…", signature: "abc" } as unknown as Block, { type: "text", text: "hello" }],
  });
  // A row saved by an older version, thinking included.
  db.prepare("INSERT INTO chat_messages (chat_id, role, content) VALUES ('c2', 'user', ?)").run(JSON.stringify("next"));
  db.prepare("INSERT INTO chat_messages (chat_id, role, content) VALUES ('c2', 'assistant', ?)").run(
    JSON.stringify([{ type: "thinking", thinking: "x", signature: "y" }, { type: "text", text: "ok" }]),
  );
  const h = JSON.stringify(loadHistory(db, "c2"));
  assert.ok(!h.includes("thinking"));
  assert.match(h, /hello/);
  assert.match(h, /ok/);
});

test("asking for an invite twice returns the same link, so a forwarded link keeps working", async () => {
  const { ctx } = setup();
  await runTool(ctx, "create_job", { client_name: "Brand X", budget_usd: "100" });
  await runTool(ctx, "add_team_member", { job_id: 1, name: "Tunde", amount: "200", amount_currency: "usd" });
  const a = await runTool(ctx, "invite_payee", { name: "Tunde" }) as { link: string };
  const b = await runTool(ctx, "invite_payee", { name: "tunde" }) as { link: string };
  assert.equal(a.link, b.link);
});

test("a Pay button pays exactly what it showed, once; an older button pays nothing", async () => {
  const { db, ctx } = setup();
  const { claimPayoutBatch } = await import("../engine/jobs.js");
  await runTool(ctx, "create_job", { client_name: "Brand X", budget_usd: "100" });
  for (const name of ["Ada", "Ben"]) {
    await runTool(ctx, "add_team_member", { job_id: 1, name, amount: "5", amount_currency: "usd" });
    await runTool(ctx, "set_payee_details", { name, currency: "usd", currency_evidence: "usd", wallet: WALLET });
  }
  db.prepare("UPDATE collaborators SET approved_by_manager = 1").run();
  (await import("../engine/jobs.js")).approveRules(db, 1);
  await runTool(ctx, "record_client_payment", { amount_usd: "100", job_id: 1 });

  await runTool(ctx, "prepare_payouts", { job_id: 1 });
  const first = ctx.actions.at(-1) as { kind: "pay"; batchId: number };
  await runTool(ctx, "remove_team_member", { job_id: 1, name: "Ben" });
  await runTool(ctx, "prepare_payouts", { job_id: 1 });
  const second = ctx.actions.at(-1) as { kind: "pay"; batchId: number };

  const old = claimPayoutBatch(db, ctx.userId, first.batchId);
  assert.equal(old.ok, false, "the button made before Ben was removed must not pay");
  const ok = claimPayoutBatch(db, ctx.userId, second.batchId);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.snapshot.lines.length, 1);
  assert.equal(claimPayoutBatch(db, ctx.userId, second.batchId).ok, false, "a button can't be used twice");
  const other = ensureUser(db, "999");
  assert.equal(claimPayoutBatch(db, other, second.batchId).ok, false, "another manager can't use it");
});

test("cache breakpoint goes on the latest message without changing stored history", async () => {
  const { withCacheBreakpoints } = await import("./brain.js");
  const msgs = [
    { role: "user" as const, content: "hi" },
    { role: "assistant" as const, content: [{ type: "text" as const, text: "hello" }] },
    { role: "user" as const, content: "who do I owe?" },
  ];
  const out = withCacheBreakpoints(msgs);
  assert.deepEqual((out[2]!.content as unknown as { cache_control?: unknown }[])[0]!.cache_control, { type: "ephemeral" });
  assert.equal(msgs[2]!.content, "who do I owe?", "the original is untouched");
  assert.ok(!JSON.stringify(out.slice(0, 2)).includes("cache_control"));
});

// ---------- colleague's review: A (changes need approval), B (reported vs verified), C (full snapshot) ----------

async function approvedJobWithAda() {
  const env = setup();
  const { db, ctx } = env;
  await runTool(ctx, "create_job", { client_name: "Brand X", budget_usd: "100" });
  await runTool(ctx, "add_team_member", { job_id: 1, name: "Ada", amount: "5", amount_currency: "usd" });
  await runTool(ctx, "set_payee_details", { name: "Ada", currency: "usd", currency_evidence: "usd please", wallet: WALLET });
  db.prepare("UPDATE collaborators SET approved_by_manager = 1").run();
  const { approveRules } = await import("../engine/jobs.js");
  approveRules(db, 1);
  await runTool(ctx, "record_client_payment", { amount_usd: "100", job_id: 1 });
  return env;
}

test("A: someone added to an already-approved job isn't payable until Toby approves the change", async () => {
  const { db, ctx } = await approvedJobWithAda();
  const OTHER = "0x3333333333333333333333333333333333333333";
  await runTool(ctx, "add_team_member", { job_id: 1, name: "Ben", amount: "1", amount_currency: "usd" });
  await runTool(ctx, "set_payee_details", { name: "Ben", currency: "usd", currency_evidence: "usd", wallet: OTHER });
  db.prepare("UPDATE collaborators SET approved_by_manager = 1 WHERE name = 'Ben'").run();

  const prep = (await runTool(ctx, "prepare_payouts", { job_id: 1 })) as { ready: { name: string }[]; held: { name: string; because: string }[] };
  assert.deepEqual(prep.ready.map((r) => r.name), ["Ada"], "only Ada, whose amount was approved");
  assert.match(prep.held.find((h) => h.name === "Ben")!.because, /haven't approved this amount/);

  const ask = (await runTool(ctx, "request_approval", { kind: "job_rules", job_id: 1 })) as { approving: string };
  assert.match(ask.approving, /Ben \$1/);
  const { approveRules, releaseHeld } = await import("../engine/jobs.js");
  assert.equal(approveRules(db, 1).newlyApproved, 1);
  releaseHeld(db, 1);
  const after = (await runTool(ctx, "prepare_payouts", { job_id: 1 })) as { ready: { name: string }[] };
  assert.deepEqual(after.ready.map((r) => r.name).sort(), ["Ada", "Ben"]);
});

test("A: changing an amount withdraws the old one and holds the new one for approval", async () => {
  const { ctx } = await approvedJobWithAda();
  await runTool(ctx, "change_amount", { job_id: 1, name: "Ada", amount: "8", amount_currency: "usd" });
  const prep = (await runTool(ctx, "prepare_payouts", { job_id: 1 })) as { ready: unknown[]; held: { because: string }[] };
  assert.equal(prep.ready.length, 0, "neither the old $5 nor the new $8 is payable yet");
  assert.match(prep.held[0]!.because, /haven't approved this amount/);
});

test("A + C: a changed wallet removes approval, and the Pay button made before it pays nothing", async () => {
  const { db, ctx } = await approvedJobWithAda();
  await runTool(ctx, "prepare_payouts", { job_id: 1 });
  const button = ctx.actions.at(-1) as { kind: "pay"; batchId: number };

  const res = (await runTool(ctx, "set_payee_details", { name: "Ada", wallet: "0x4444444444444444444444444444444444444444" })) as {
    approval_removed?: string;
  };
  assert.ok(res.approval_removed, "the agent is told Ada needs re-approval");
  const { claimPayoutBatch } = await import("../engine/jobs.js");
  const claim = claimPayoutBatch(db, ctx.userId, button.batchId);
  assert.equal(claim.ok, false);
});

test("C: the Pay snapshot records each payee's wallet, token and amount", async () => {
  const { db, ctx } = await approvedJobWithAda();
  await runTool(ctx, "prepare_payouts", { job_id: 1 });
  const button = ctx.actions.at(-1) as { kind: "pay"; batchId: number };
  const { claimPayoutBatch } = await import("../engine/jobs.js");
  const claim = claimPayoutBatch(db, ctx.userId, button.batchId);
  assert.ok(claim.ok);
  if (claim.ok) {
    const line = claim.snapshot.lines[0]!;
    assert.equal(line.wallet.toLowerCase(), WALLET);
    assert.equal(line.currency, "USDT");
    assert.equal(line.amount, "5000000");
    assert.equal(claim.snapshot.totals.USDT, "5000000");
  }
});

test("B: client money is 'reported' without a hash, 'verified' with a checked hash, refused if it didn't arrive", async () => {
  const { db, ctx } = setup();
  await runTool(ctx, "create_job", { client_name: "Brand X", budget_usd: "100" });
  db.prepare("UPDATE jobs SET status = 'rules_approved'").run();

  const reported = (await runTool(ctx, "record_client_payment", { amount_usd: "40", job_id: 1 })) as { verification: string; note: string };
  assert.equal(reported.verification, "reported");
  assert.match(reported.note, /not checked on chain/);

  const HASH = "0x" + "ab".repeat(32);
  ctx.managerWallet = WALLET as `0x${string}`;
  ctx.verifyPayment = async (_h, _to, amount) => (amount <= 60_000_000n ? { ok: true, received: amount } : { ok: false, reason: "only 60 USD₮ arrived" });
  const verified = (await runTool(ctx, "record_client_payment", { amount_usd: "60", job_id: 1, tx_hash: HASH })) as { verification: string };
  assert.equal(verified.verification, "verified");

  await assert.rejects(() => runTool(ctx, "record_client_payment", { amount_usd: "90", job_id: 1, tx_hash: "0x" + "cd".repeat(32) }), /Not recorded: only 60/);
  const { receivedBreakdown } = await import("../engine/jobs.js");
  const b = receivedBreakdown(db, 1);
  assert.equal(b.reported, 40_000_000n);
  assert.equal(b.verified, 60_000_000n);
});

test("B: reading a receipt counts only USD₮ sent to the manager's wallet", async () => {
  const { usdtReceivedIn } = await import("../chain/verify.js");
  const { encodeEventTopics, encodeAbiParameters, erc20Abi } = await import("viem");
  const { CELO_ADDRESSES } = await import("../config.js");
  const log = (token: string, to: string, value: bigint) => ({
    address: token,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: "0x9999999999999999999999999999999999999999", to: to as `0x${string}` } }) as `0x${string}`[],
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  });
  const me = WALLET as `0x${string}`;
  const logs = [
    log(CELO_ADDRESSES.USDT, me, 7_000_000n),
    log(CELO_ADDRESSES.CNGN, me, 9_000_000n), // wrong token
    log(CELO_ADDRESSES.USDT, "0x8888888888888888888888888888888888888888", 5_000_000n), // someone else
  ];
  assert.equal(usdtReceivedIn(logs, me), 7_000_000n);
});

test("an existing database gets the new columns and keeps amounts it had already approved", async () => {
  const Database = (await import("better-sqlite3")).default;
  const { migrate } = await import("../db/db.js");
  const old = new Database(":memory:");
  old.exec(`
    CREATE TABLE jobs (id INTEGER PRIMARY KEY, status TEXT, rules_approved_at TEXT);
    CREATE TABLE obligations (id INTEGER PRIMARY KEY, job_id INTEGER, status TEXT);
    CREATE TABLE client_payments (id INTEGER PRIMARY KEY, amount TEXT);
    CREATE TABLE payout_batches (id INTEGER PRIMARY KEY, payment_ids TEXT);
    INSERT INTO jobs VALUES (1, 'active', '2026-11-28 18:00:00'), (2, 'draft', NULL);
    INSERT INTO obligations VALUES (1, 1, 'open'), (2, 2, 'open');
  `);
  migrate(old);
  migrate(old); // safe to run twice
  const rows = old.prepare("SELECT id, approved_at FROM obligations ORDER BY id").all() as { id: number; approved_at: string | null }[];
  assert.equal(rows[0]!.approved_at, "2026-11-28 18:00:00");
  assert.equal(rows[1]!.approved_at, null);
});

test("wallet balance: shows USD₮, cNGN, CELO and whether everyone owed is covered", async () => {
  const { ctx } = setup();
  await runTool(ctx, "create_job", { client_name: "Brand X", budget_usd: "100" });
  await runTool(ctx, "add_team_member", { job_id: 1, name: "Ada", amount: "2000", amount_currency: "naira" });
  await runTool(ctx, "add_team_member", { job_id: 1, name: "Ben", amount: "3", amount_currency: "usd" });

  await assert.rejects(() => runTool(ctx, "wallet_balance", {}), /No payout wallet/);

  ctx.managerWallet = WALLET as `0x${string}`;
  ctx.getBalances = async () => ({ usdt: 3_900_000n, cngn: 0n, celo: 32_900_000_000_000_000_000n });
  ctx.estimateNairaCost = async (cngn) => (cngn === 2_000_000_000n ? 1_390_000n : undefined);
  const r = (await runTool(ctx, "wallet_balance", {})) as Record<string, unknown>;
  assert.equal(r.usdt, "$3.90");
  assert.equal(r.celo, "32.90");
  assert.equal(r.naira_owed_costs_about, "$1.39");
  assert.equal(r.covers_everyone_owed, false); // $3 + $1.39 > $3.90
  assert.equal(r.short_by, "$0.49");
});

test("demo accounts are told Pay is simulated; the owner's prompt has no demo rule", () => {
  assert.match(systemPrompt("2026-12-02", "Judge", true), /DEMO ACCOUNT/);
  assert.doesNotMatch(systemPrompt("2026-12-02", "Toby", false), /DEMO ACCOUNT/);
});

test("one Approve button covers everyone ready; people missing details are listed, not included", async () => {
  const { ctx } = setup();
  await runTool(ctx, "create_job", { client_name: "Launch kit", budget_usd: "20" });
  for (const [name, amt, cur] of [["Soa", "8", "usd"], ["Dayo", "7000", "naira"], ["Michiie", "4", "usd"]]) {
    await runTool(ctx, "add_team_member", { job_id: 1, name, amount: amt, amount_currency: cur });
  }
  await runTool(ctx, "set_payee_details", { name: "Soa", currency: "usd", currency_evidence: "USD", wallet: WALLET });
  await runTool(ctx, "set_payee_details", { name: "Dayo", currency: "naira", currency_evidence: "naira", wallet: "0x3333333333333333333333333333333333333333" });
  const r = (await runTool(ctx, "request_approval", { kind: "payee", job_id: 1 })) as { approving: string[]; still_waiting: string[] };
  assert.equal(ctx.actions.length, 1, "one button, not one per person");
  assert.equal(r.approving.length, 2);
  assert.ok(r.still_waiting.some((w) => w.startsWith("Michiie")));
});
