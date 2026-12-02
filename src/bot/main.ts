/**
 * Telegram interface, command version (P0). It drives the same job engine the AI layer will use,
 * so the money flow can be proven on mainnet before natural-language understanding is added.
 *
 * Manager commands:
 *   /newjob Brand X | 1000 | Campaign banners          client | budget in USD₮ | title
 *   /addpayee 7 | Ada | 60000 | design                   job | name | amount | role (currency from Ada's preference)
 *   /invite Ada                                          link for Ada to confirm currency + wallet herself
 *   /setpayee Ada | cngn | 0xWallet                      or Toby enters it himself
 *   /approvepayee Ada                                    Toby's final say
 *   /approve 7                                           approve the job's payment rules (lists any gaps)
 *   /received 7 | 1000 | 0xTxHash                        record the client's payment (until the watcher is built)
 *   /payout 7                                            the agent pays everyone it's allowed to
 *   /status 7                                            what's owed, paid, held
 * Payee: opens t.me/<bot>?start=inv_<token>, taps Naira or USD₮, then sends their wallet (plain text is fine).
 */
import { Bot, InlineKeyboard } from "grammy";
import { existsSync, readFileSync } from "node:fs";
import type { Address } from "viem";
import { assertNoOwnerKeyInEnv, env, isLiveManager, liveManagerIds, requireKey } from "../config.js";
import { privateKeyToAddress } from "viem/accounts";
import { openDb } from "../db/db.js";
import {
  addObligation,
  approveCollaborator,
  approveRules,
  claimApprovalBatch,
  createApprovalBatch,
  listJobs,
  payeeApprovalState,
  unapprovedAmounts,
  createInvite,
  createJob,
  ensureUser,
  jobSummary,
  missingForApproval,
  proposePayments,
  recordClientPayment,
  claimPayoutBatch,
  type PayoutSnapshot,
  ownJob,
  receivedFor,
  releaseHeld,
  upsertCollaborator,
} from "../engine/jobs.js";
import { runApprovedPayments } from "../engine/executor.js";
import { loadSession } from "../chain/altana.js";
import { display, toAtomic, type Currency } from "../engine/units.js";
import { anthropicLlm, converse, noteEvent, type Llm } from "../agent/brain.js";
import { verifyUsdtPayment } from "../chain/verify.js";
import { estimateNairaCostUsdt, getBalances } from "../chain/balance.js";

/** Proof-of-concept: one manager, whose Altana wallet is in .secrets/wallet.json. */
const managerWallet = (): Address | undefined =>
  existsSync(".secrets/wallet.json") ? (JSON.parse(readFileSync(".secrets/wallet.json", "utf8")) as { address: Address }).address : undefined;
import type { PendingAction } from "../agent/tools.js";

// The owner's admin key must never be readable by the bot (it lives in .env.owner).
assertNoOwnerKeyInEnv();

/** Says which agent key the bot will pay with, so a re-grant is visibly picked up after restart. */
function describeAgentKey(): string {
  const key = env().SESSION_PRIVATE_KEY;
  if (!key) return "Agent key: none (payouts disabled until one is granted)";
  const addr = privateKeyToAddress(key as `0x${string}`);
  if (!existsSync(".secrets/session.json")) return `Agent key ${addr}: not granted yet`;
  try {
    const s = loadSession(readFileSync(".secrets/session.json", "utf8"), key as `0x${string}`);
    const left = s.expiry - Math.floor(Date.now() / 1000);
    const exp = new Date(s.expiry * 1000).toLocaleString("en-GB", { timeZone: "Africa/Lagos" });
    return `Agent key ${addr}: ${left > 0 ? `expires ${exp} Lagos (${Math.floor(left / 3600)}h left)` : `EXPIRED ${exp} Lagos`}`;
  } catch {
    return `Agent key ${addr}: doesn't match the granted session in .secrets/session.json; grant again`;
  }
}

const token = env().TELEGRAM_BOT_TOKEN;
if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not set");

const db = openDb();
const bot = new Bot(token);
const parts = (s: string) => s.split("|").map((x) => x.trim());
const currencyOf = (s: string): Currency => {
  const c = s.toLowerCase();
  if (c === "cngn" || c === "naira" || c === "ngn") return "CNGN";
  if (c === "usdt" || c === "usd" || c === "dollars") return "USDT";
  throw new Error(`"${s}" — say naira or usdt`);
};
const me = (ctx: { from?: { id: number; first_name?: string } }) => ensureUser(db, String(ctx.from!.id), ctx.from!.first_name);
const collabByName = (userId: number, name: string) =>
  db.prepare("SELECT * FROM collaborators WHERE user_id = ? AND name = ?").get(userId, name) as
    | { id: number; currency: Currency | null }
    | undefined;

function safe(handler: (ctx: any) => Promise<unknown> | unknown) {
  return async (ctx: any) => {
    try {
      await handler(ctx);
    } catch (e) {
      await ctx.reply(`⚠️ ${e instanceof Error ? e.message : String(e)}`);
    }
  };
}

bot.command(
  "start",
  safe(async (ctx) => {
    const payload: string = ctx.match ?? "";
    if (payload.startsWith("inv_")) {
      const c = db.prepare("SELECT id, name FROM collaborators WHERE invite_token = ?").get(payload.slice(4)) as
        | { id: number; name: string }
        | undefined;
      if (!c) {
        // An old link, or one they already used: if we know them, just show where they stand.
        if (payeeRows(ctx.from.id).length) return payeeStatusReply(ctx);
        return ctx.reply("This invite link isn't valid any more. Ask your manager for a new one.");
      }
      // One Telegram account is one payee per manager: drop any older link (e.g. a test payee on this phone).
      db.prepare(
        "UPDATE collaborators SET telegram_id = NULL WHERE telegram_id = ? AND id != ? AND user_id = (SELECT user_id FROM collaborators WHERE id = ?)",
      ).run(String(ctx.from.id), c.id, c.id);
      db.prepare("UPDATE collaborators SET telegram_id = ?, invite_token = NULL WHERE id = ?").run(String(ctx.from.id), c.id);
      return ctx.reply(`Hi ${c.name}! You've been added to a payroll.\n\nHow would you like to be paid?`, {
        reply_markup: currencyButtons(),
      });
    }
    me(ctx);
    return ctx.reply(
      "Hi! I'm your operations manager for jobs. Just tell me about work in plain words, e.g. \"Got a $1,500 job from Brand X. Ada does graphics for 60k naira.\" I'll set it up and keep track of who you owe." +
        (isLive(ctx)
          ? ""
          : "\n\n🧪 You're in demo mode: everything works, but the Pay button simulates the payouts, so no money moves. Try inviting a friend as a payee to see their side too."),
    );
  }),
);

// ---- payee side: buttons or plain words, no exact commands needed ----
type PayeeRow = { id: number; name: string; user_id: number; currency: Currency | null; wallet_address: string | null; approved_by_manager: number };
const payeeRows = (tgId: number) =>
  db
    .prepare("SELECT id, name, user_id, currency, wallet_address, approved_by_manager FROM collaborators WHERE telegram_id = ?")
    .all(String(tgId)) as PayeeRow[];

const currencyButtons = () => new InlineKeyboard().text("🇳🇬 Naira (cNGN)", "cur:CNGN").text("💵 USD₮", "cur:USDT");
const ADDRESS_RE = /0x[a-fA-F0-9]{40}/;
const currencyInText = (t: string): Currency | undefined => {
  const s = t.toLowerCase();
  const naira = /\b(naira|ngn|cngn)\b/.test(s);
  const usd = /\b(usdt|usd|dollars?)\b|usd₮/.test(s);
  return naira && !usd ? "CNGN" : usd && !naira ? "USDT" : undefined;
};

async function payeeStatusReply(ctx: any) {
  const rows = payeeRows(ctx.from.id);
  const p = rows[0]!;
  if (!p.currency) return ctx.reply("How would you like to be paid?", { reply_markup: currencyButtons() });
  if (!p.wallet_address) return ctx.reply("Now send your Celo wallet address (it starts with 0x).");
  return ctx.reply(
    `You're all set: paid in ${p.currency === "CNGN" ? "naira (cNGN)" : "USD₮"} to ${p.wallet_address.slice(0, 6)}…${p.wallet_address.slice(-4)}. I'll message you here when you're paid.`,
  );
}

/** "Ready to approve" message + one button for everyone ready on these jobs (or all open jobs). */
function payeeApprovalOffer(userId: number, jobIds?: number[]) {
  const st = payeeApprovalState(db, userId, jobIds);
  const lines: string[] = [];
  let keyboard: InlineKeyboard | undefined;
  if (st.ready.length) {
    const { batchId, label } = createApprovalBatch(db, userId, st.ready);
    lines.push(
      `Ready to add to payroll: ${st.ready
        .map((r) => `${r.name} (${r.currency === "CNGN" ? "naira" : "USD₮"}, ${r.wallet.slice(0, 6)}…${r.wallet.slice(-4)})`)
        .join(", ")}.`,
    );
    keyboard = new InlineKeyboard().text(label, `pa:${batchId}`);
  }
  if (st.waiting.length) lines.push(`Still waiting on: ${st.waiting.map((w) => `${w.name} (${w.missing.join(" and ")})`).join(", ")}.`);
  return { lines, keyboard, jobIds: st.jobIds };
}

/** After payees are approved: who's still waiting, and an Approve button for any job that's now fully ready. */
function afterPayeeApproval(userId: number) {
  const st = payeeApprovalState(db, userId);
  const lines: string[] = [];
  if (st.waiting.length) lines.push(`Still waiting on: ${st.waiting.map((w) => `${w.name} (${w.missing.join(" and ")})`).join(", ")}.`);
  let keyboard: InlineKeyboard | undefined;
  for (const j of listJobs(db, userId)) {
    if (missingForApproval(db, j.id).length) continue;
    if (j.status !== "draft" && !unapprovedAmounts(db, j.id).length) continue;
    keyboard ??= new InlineKeyboard();
    keyboard.text(`✅ Approve ${j.status === "draft" ? "payment rules" : "changes"}: ${j.client_name}`.slice(0, 64), `aj:${j.id}`).row();
  }
  if (keyboard) lines.push("Everyone on the job below is set. Approve its payment rules:");
  return { lines, keyboard };
}

/** Saves what a payee confirmed; when they're complete, tells their manager and offers the Approve button. */
async function savePayee(ctx: any, update: { currency?: Currency; wallet?: string }) {
  const rows = payeeRows(ctx.from.id);
  for (const r of rows) {
    upsertCollaborator(db, r.user_id, { name: r.name, currency: update.currency, wallet: update.wallet, source: "payee" });
  }
  for (const r of payeeRows(ctx.from.id)) {
    const was = rows.find((x) => x.id === r.id)!;
    const lostApproval = was.approved_by_manager && !r.approved_by_manager;
    const becameComplete = (r.currency && r.wallet_address && !(was.currency && was.wallet_address)) || lostApproval;
    const changed = r.currency !== was.currency || r.wallet_address !== was.wallet_address;
    if (!changed) continue;
    const manager = db.prepare("SELECT telegram_id FROM users WHERE id = ?").get(r.user_id) as { telegram_id: string };
    const detail = `${r.currency ? (r.currency === "CNGN" ? "naira (cNGN)" : "USD₮") : "currency not chosen yet"}, ${
      r.wallet_address ? `wallet ${r.wallet_address.slice(0, 6)}…${r.wallet_address.slice(-4)}` : "no wallet yet"
    }`;
    noteEvent(db, manager.telegram_id, `${r.name} updated their own details through the invite: ${detail}.`);
    if (becameComplete) {
      // One button for everyone now ready on this payee's jobs, sent with the notification itself.
      const theirJobs = (
        db.prepare("SELECT DISTINCT job_id FROM obligations WHERE collaborator_id = ? AND status = 'open'").all(r.id) as { job_id: number }[]
      ).map((x) => x.job_id);
      const offer = payeeApprovalOffer(r.user_id, theirJobs.length ? theirJobs : undefined);
      const head = lostApproval
        ? `${r.name} changed their payout details: ${detail}. They're off payroll until you approve the new details.`
        : `${r.name} confirmed their details through the invite: ${detail}.`;
      await bot.api
        .sendMessage(manager.telegram_id, [head, ...offer.lines].join("\n"), { reply_markup: offer.keyboard })
        .catch((e) => console.error("couldn't notify manager", e));
    }
  }
  return payeeStatusReply(ctx);
}

bot.command(
  "currency",
  safe(async (ctx) => {
    if (!payeeRows(ctx.from.id).length) return ctx.reply("Open your invite link first.");
    const c = currencyInText(ctx.match ?? "");
    if (!c) return ctx.reply("How would you like to be paid?", { reply_markup: currencyButtons() });
    const wallet = (ctx.match ?? "").match(ADDRESS_RE)?.[0];
    return savePayee(ctx, { currency: c, wallet });
  }),
);

bot.command(
  "wallet",
  safe(async (ctx) => {
    if (!payeeRows(ctx.from.id).length) return ctx.reply("Open your invite link first.");
    const wallet = (ctx.match ?? "").match(ADDRESS_RE)?.[0];
    if (!wallet) return ctx.reply("Send your Celo wallet address. It starts with 0x and has 42 characters.");
    return savePayee(ctx, { wallet, currency: currencyInText(ctx.match ?? "") });
  }),
);

bot.callbackQuery(
  /^cur:(CNGN|USDT)$/,
  safe(async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!payeeRows(ctx.from.id).length) return ctx.reply("Open your invite link first.");
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    return savePayee(ctx, { currency: (ctx.match as RegExpMatchArray)[1] as Currency });
  }),
);

// ---- manager side ----
bot.command(
  "newjob",
  safe(async (ctx) => {
    const [client, budget, title] = parts(ctx.match);
    if (!client || !budget) return ctx.reply("Usage: /newjob Brand X | 1000 | Campaign banners");
    const id = createJob(db, me(ctx), { clientName: client, budget: toAtomic(budget, "USDT"), title });
    return ctx.reply(`Job #${id} created: ${client}, ${display(toAtomic(budget, "USDT"), "USDT")}.\nWho's working on it? /addpayee ${id} | Name | amount | role`);
  }),
);

bot.command(
  "addpayee",
  safe(async (ctx) => {
    const [jobId, name, amount, role] = parts(ctx.match);
    if (!jobId || !name || !amount) return ctx.reply("Usage: /addpayee 7 | Ada | 60000 | design");
    const userId = me(ctx);
    const collabId = upsertCollaborator(db, userId, { name });
    const c = collabByName(userId, name)!;
    if (!c.currency) {
      // Infer, don't assume: ask instead of guessing a currency from a clue.
      addObligation(db, Number(jobId), { collaboratorId: collabId, amount: toAtomic(amount, "CNGN"), currency: "CNGN", role });
      return ctx.reply(
        `Added ${name} (recorded as ₦${amount} for now). I don't know yet how ${name} wants to be paid.\n` +
          `• Send them a link: /invite ${name}\n• Or set it yourself: /setpayee ${name} | naira | 0xWallet`,
      );
    }
    addObligation(db, Number(jobId), { collaboratorId: collabId, amount: toAtomic(amount, c.currency), currency: c.currency, role });
    return ctx.reply(`Added ${name}: ${display(toAtomic(amount, c.currency), c.currency)}.`);
  }),
);

bot.command(
  "invite",
  safe(async (ctx) => {
    const c = collabByName(me(ctx), ctx.match.trim());
    if (!c) return ctx.reply("No collaborator with that name.");
    const t = createInvite(db, c.id);
    return ctx.reply(`Forward this to ${ctx.match.trim()}:\nhttps://t.me/${ctx.me.username}?start=inv_${t}`);
  }),
);

bot.command(
  "setpayee",
  safe(async (ctx) => {
    const [name, cur, wallet] = parts(ctx.match);
    if (!name || !cur || !wallet) return ctx.reply("Usage: /setpayee Ada | naira | 0xWallet");
    upsertCollaborator(db, me(ctx), { name, currency: currencyOf(cur), wallet, source: "manager" });
    return ctx.reply(`Saved ${name}. Approve them for payroll with /approvepayee ${name}`);
  }),
);

bot.command(
  "approvepayee",
  safe(async (ctx) => {
    const c = collabByName(me(ctx), ctx.match.trim());
    if (!c) return ctx.reply("No collaborator with that name.");
    approveCollaborator(db, c.id);
    return ctx.reply(`${ctx.match.trim()} is approved for payroll.`);
  }),
);

bot.command(
  "approve",
  safe(async (ctx) => {
    const jobId = Number(ctx.match);
    const gaps = missingForApproval(db, jobId);
    if (gaps.length) return ctx.reply(`Before you approve, I still need:\n• ${gaps.join("\n• ")}`);
    approveRules(db, jobId);
    return ctx.reply(`Rules approved for job #${jobId}. When the client pays, I'll pay the team within these rules.`);
  }),
);

bot.command(
  "received",
  safe(async (ctx) => {
    const [jobId, amount, hash] = parts(ctx.match);
    if (!amount || !hash) return ctx.reply("Usage: /received 7 | 1000 | 0xTxHash");
    const r = recordClientPayment(db, me(ctx), { amount: toAtomic(amount, "USDT"), txHash: hash, jobId: jobId ? Number(jobId) : undefined });
    if (!r.matched) return ctx.reply("I couldn't match that payment to one job, so I'm holding it. Which job is it for?");
    const proposals = releaseHeld(db, r.jobId);
    const ready = proposals.filter((p) => p.status === "approved").length;
    return ctx.reply(`Recorded for job #${r.jobId}. ${ready} payment(s) ready. Run /payout ${r.jobId}`);
  }),
);

/** Tells each payee who joined through Telegram that they've been paid, with the transaction link. */
async function notifyPayees(paid: { paymentId: number; txHash: string }[]) {
  for (const p of paid) {
    const row = db
      .prepare(
        `SELECT c.telegram_id, c.name, p.amount, p.currency, j.client_name, j.title, u.name AS manager
         FROM payments p JOIN obligations o ON o.id = p.obligation_id JOIN collaborators c ON c.id = o.collaborator_id
         JOIN jobs j ON j.id = o.job_id JOIN users u ON u.id = j.user_id WHERE p.id = ?`,
      )
      .get(p.paymentId) as
      | { telegram_id: string | null; name: string; amount: string; currency: Currency; client_name: string; title: string | null; manager: string | null }
      | undefined;
    if (!row?.telegram_id) continue; // payee never opened an invite link, so we can't message them
    const what = row.title ? `${row.title} (${row.client_name})` : row.client_name;
    const token = row.currency === "CNGN" ? "cNGN, digital naira on Celo" : "USD₮ on Celo";
    await bot.api
      .sendMessage(
        row.telegram_id,
        `💸 You've been paid ${display(row.amount, row.currency)} (${token})${row.manager ? ` by ${row.manager}` : ""} for ${what}.\nhttps://celoscan.io/tx/${p.txHash}`,
      )
      .catch((e) => console.error("couldn't notify payee", e));
  }
}

const REPO = "https://github.com/VibeCodeWithAce/Toby";
/** Only the wallet owner's Telegram account moves real money. Everyone else gets the same flow, simulated. */
const isLive = (ctx: { from?: { id: number } }) => !!ctx.from && isLiveManager(ctx.from.id);

/** Demo mode: shows exactly what the Pay button would have sent, without touching the wallet. */
function simulatePayout(snapshot: PayoutSnapshot): string {
  const lines = snapshot.lines.map(
    (l) => `• ${l.name}: ${display(l.amount, l.currency)} (${l.currency === "CNGN" ? "naira, cNGN" : "USD₮"}) → ${l.wallet.slice(0, 6)}…${l.wallet.slice(-4)}`,
  );
  return [
    "🧪 Demo mode: no money moved.",
    "",
    "With a connected wallet, this tap would have sent:",
    ...lines,
    "",
    "Naira payouts are converted from USD₮ at a live Textile FX quote first. Each one checks the agent key's caps and expiry on Celo.",
    "",
    `Only the wallet owner's account pays for real. Real mainnet payouts, with Celoscan links: ${REPO}/blob/main/JUDGES.md`,
  ].join("\n");
}

/** Runs the approved payouts for a job from the proof-of-concept wallet + agent session (.secrets). */
async function payJob(jobId: number, snapshot?: PayoutSnapshot): Promise<string> {
  if (!snapshot) proposePayments(db, jobId);
  if (!existsSync(".secrets/session.json")) return "The agent has no key yet. Run the grant step first.";
  const session = loadSession(readFileSync(".secrets/session.json", "utf8"), requireKey("SESSION_PRIVATE_KEY"));
  const wallet = (JSON.parse(readFileSync(".secrets/wallet.json", "utf8")) as { address: Address }).address;
  const results = await runApprovedPayments(db, jobId, { session, wallet, snapshot });
  if (!results.length) return `Nothing approved to pay on job #${jobId}.`;
  await notifyPayees(results.filter((r) => r.ok && r.txHash).map((r) => ({ paymentId: r.paymentId, txHash: r.txHash! })));
  return results.map((r) => `${r.ok ? "✅" : "❌"} ${r.message}${r.txHash ? `\nhttps://celoscan.io/tx/${r.txHash}` : ""}`).join("\n\n");
}

bot.command(
  "payout",
  safe(async (ctx) => {
    const jobId = Number(ctx.match);
    ownJob(db, me(ctx), jobId);
    if (!isLive(ctx)) return ctx.reply("Demo account: ask me in plain words to get payroll ready, then tap Pay to see the simulated payout.");
    await ctx.reply("Paying the team…");
    return ctx.reply(await payJob(jobId));
  }),
);

bot.command(
  "status",
  safe(async (ctx) => {
    const s = jobSummary(db, Number(ctx.match));
    const lines = s.obligations.map((o) => `• ${o.name}: ${display(o.amount, o.currency)} — ${o.status}`);
    const held = s.payments.filter((p) => p.status === "held").map((p) => `• ${p.name}: held (${p.hold_reason})`);
    return ctx.reply(
      `Job #${s.job.id} — ${s.job.client_name}\nReceived: ${display(s.received, "USDT")} of ${display(String(s.job.budget_amount), "USDT")}\n\nTeam:\n${lines.join("\n") || "none yet"}${held.length ? `\n\nHeld:\n${held.join("\n")}` : ""}`,
    );
  }),
);

bot.command("whoami", (ctx) =>
  ctx.reply(`Your Telegram ID is ${ctx.from?.id}. ${isLive(ctx) ? "This account pays for real." : "This account is in demo mode: Pay is simulated."}`),
);

bot.command(
  "balance",
  safe(async (ctx) => {
    if (!isLive(ctx)) return ctx.reply("Demo account: no wallet is connected, so there's no balance to show.");
    const w = managerWallet();
    if (!w) return ctx.reply("No payout wallet is set up yet.");
    const b = await getBalances(w);
    return ctx.reply(
      `Wallet ${w.slice(0, 6)}…${w.slice(-4)}\nUSD₮: ${display(b.usdt, "USDT")}\ncNGN: ${display(b.cngn, "CNGN")}\nCELO: ${(Number(b.celo) / 1e18).toFixed(2)}`,
    );
  }),
);

// ---- natural language: everything that isn't a command goes to the AI agent ----
const anthropicKey = env().ANTHROPIC_API_KEY;
let llmPromise: Promise<Llm> | undefined;
const llm = () => (llmPromise ??= anthropicKey ? anthropicLlm(anthropicKey) : Promise.reject(new Error("ANTHROPIC_API_KEY is not set")));

function keyboard(actions: PendingAction[]) {
  if (!actions.length) return undefined;
  const kb = new InlineKeyboard();
  for (const a of actions) {
    const data =
      a.kind === "approve_payee"
        ? `ap:${a.collaboratorId}`
        : a.kind === "approve_payees"
          ? `pa:${a.batchId}`
          : a.kind === "approve_job"
            ? `aj:${a.jobId}`
            : `pb:${a.batchId}`;
    kb.text(a.label, data).row();
  }
  return kb;
}

bot.on(
  "message:text",
  safe(async (ctx) => {
    const text: string = ctx.message.text;
    if (text.startsWith("/")) return ctx.reply("I don't know that command. You can also just tell me what's going on in plain words.");
    const isManager = db.prepare("SELECT 1 FROM users WHERE telegram_id = ?").get(String(ctx.from.id));
    if (!isManager && payeeRows(ctx.from.id).length) {
      const wallet = text.match(ADDRESS_RE)?.[0];
      const currency = currencyInText(text);
      if (wallet || currency) return savePayee(ctx, { wallet, currency });
      return payeeStatusReply(ctx);
    }
    await ctx.replyWithChatAction("typing");
    const { reply, actions } = await converse({
      db,
      llm: await llm(),
      chatId: String(ctx.chat.id),
      userId: me(ctx),
      text,
      managerName: ctx.from.first_name,
      botUsername: ctx.me.username,
      managerWallet: isLive(ctx) ? managerWallet() : undefined,
      demo: !isLive(ctx),
      verifyPayment: verifyUsdtPayment,
      getBalances,
      estimateNairaCost: estimateNairaCostUsdt,
    });
    return ctx.reply(reply, { reply_markup: keyboard(actions) });
  }),
);

// ---- buttons: the only way approvals and payments happen ----
// Pay buttons from older versions pointed at a whole job; they no longer pay anything.
bot.callbackQuery(/^pay:\d+$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
  return ctx.reply("That Pay button is from an older version and is out of date. Ask me to get payroll ready again.");
});
bot.callbackQuery(
  /^(ap|pa|aj|pb):(\d+)$/,
  safe(async (ctx) => {
    const [, kind, idStr] = ctx.match as RegExpMatchArray;
    const id = Number(idStr);
    const userId = me(ctx);
    const chatId = String(ctx.chat?.id ?? ctx.from.id);
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
    if (kind === "ap") {
      const c = db.prepare("SELECT id, name FROM collaborators WHERE id = ? AND user_id = ?").get(id, userId) as { id: number; name: string } | undefined;
      if (!c) return ctx.reply("That person isn't on your team.");
      approveCollaborator(db, c.id);
      noteEvent(db, chatId, `Manager tapped Approve: ${c.name} is approved for payroll.`);
      return ctx.reply(`${c.name} is approved for payroll ✅`);
    }
    if (kind === "pa") {
      const r = claimApprovalBatch(db, userId, id);
      if (!r.ok) return ctx.reply(r.reason);
      const lines: string[] = [];
      if (r.approved.length) lines.push(`Approved for payroll ✅ ${r.approved.join(", ")}`);
      for (const s of r.skipped) lines.push(`Not approved: ${s.name}, ${s.reason}. Ask me to show the Approve button again.`);
      noteEvent(db, chatId, `Manager tapped Approve: ${r.approved.join(", ") || "nobody"} approved for payroll.${r.skipped.length ? ` Skipped: ${r.skipped.map((s) => s.name).join(", ")}.` : ""}`);
      const next = afterPayeeApproval(userId);
      return ctx.reply([...lines, ...next.lines].join("\n"), { reply_markup: next.keyboard });
    }
    if (kind === "aj") {
      const job = ownJob(db, userId, id);
      const r = approveRules(db, id);
      releaseHeld(db, id); // amounts that were waiting on this approval become payable
      const funded = receivedFor(db, id) > 0n;
      const what = r.firstApproval ? `payment rules approved for job #${id} (${job.client_name})` : `${r.newlyApproved} changed amount(s) approved on job #${id} (${job.client_name})`;
      noteEvent(db, chatId, `Manager tapped Approve: ${what}.`);
      const head = r.firstApproval ? `Rules approved for ${job.client_name} ✅` : `Changes approved for ${job.client_name} ✅`;
      return ctx.reply(
        funded
          ? `${head} The client's payment is on record, so say "get payroll ready" when you want the Pay button.`
          : `${head} When the client pays, tell me and I'll get payroll ready.`,
      );
    }
    const claim = claimPayoutBatch(db, userId, id);
    if (!claim.ok) {
      noteEvent(db, chatId, `Manager tapped an old Pay button; nothing was paid (${claim.reason})`);
      return ctx.reply(claim.reason);
    }
    if (!isLive(ctx)) {
      noteEvent(db, chatId, `Manager tapped Pay on job #${claim.jobId} (demo account): payouts were simulated, no money moved.`);
      return ctx.reply(simulatePayout(claim.snapshot), { link_preview_options: { is_disabled: true } });
    }
    await ctx.reply("Paying the team…");
    const out = await payJob(claim.jobId, claim.snapshot);
    noteEvent(db, chatId, `Manager tapped Pay on job #${claim.jobId}. Result:\n${out}`);
    return ctx.reply(out);
  }),
);

bot.catch((err) => console.error("bot error", err.error));
bot.start({
  onStart: (info) => {
    console.log(`@${info.username} is running`);
    console.log(describeAgentKey());
    const live = liveManagerIds().size;
    console.log(
      live
        ? `Real payouts: ${live} Telegram account(s) in MANAGER_TELEGRAM_IDS. Everyone else is in demo mode.`
        : "Real payouts: OFF. MANAGER_TELEGRAM_IDS is empty, so every account is in demo mode. Send /whoami to the bot to get your ID.",
    );
  },
});
