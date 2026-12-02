/**
 * The agent's tools. Each one is a thin, checked wrapper over the job engine.
 *
 * Authority split (the product's core rule):
 *   - The AI may READ everything and RECORD what Toby tells it (jobs, team, amounts, client payments).
 *   - The AI may NOT approve anyone, approve a job's rules, or move money. For those it can only
 *     REQUEST an action; the bot turns the request into a button and only Toby's tap does it.
 *   - A payee's currency is never set from a clue. It needs Toby's (or the payee's) own words.
 */
import type Database from "better-sqlite3";
import {
  addObligation,
  audit,
  cancelJob,
  cancelObligation,
  createApprovalBatch,
  payeeApprovalState,
  resetPayee,
  changeObligationAmount,
  createInvite,
  createJob,
  createPayoutBatch,
  currentPayoutSnapshot,
  findCollaborator,
  jobMoney,
  jobSummary,
  listJobs,
  missingForApproval,
  openObligations,
  ownJob,
  proposePayments,
  receivedBreakdown,
  recordClientPayment,
  releaseHeld,
  unapprovedAmounts,
  upsertCollaborator,
} from "../engine/jobs.js";
import { display, toAtomic, type Currency } from "../engine/units.js";
import type { Address } from "viem";
import type { VerifyResult } from "../chain/verify.js";
import type { Balances } from "../chain/balance.js";

type DB = Database.Database;

/** A button the bot shows Toby. Only his tap performs it. */
export type PendingAction =
  | { kind: "approve_payee"; collaboratorId: number; label: string }
  | { kind: "approve_payees"; batchId: number; label: string }
  | { kind: "approve_job"; jobId: number; label: string }
  | { kind: "pay"; batchId: number; label: string };

export type ToolContext = {
  db: DB;
  userId: number;
  botUsername?: string;
  /** The manager's Altana wallet, where client USD₮ should arrive. */
  managerWallet?: Address;
  /** Reads the wallet's USD₮, cNGN and CELO. Absent in tests unless provided. */
  getBalances?: (wallet: Address) => Promise<Balances>;
  /** About how much USD₮ a naira amount costs right now. */
  estimateNairaCost?: (cngn: bigint) => Promise<bigint | undefined>;
  /** Reads a transaction on Celo. Absent in tests unless provided. */
  verifyPayment?: (hash: string, to: Address, amount: bigint) => Promise<VerifyResult>;
  /** Filled by tools that need Toby's tap; the bot renders these as buttons under its reply. */
  actions: PendingAction[];
};

export type ToolSpec = {
  name: string;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
};

const currencyOf = (s: string): Currency => {
  const c = s.trim().toLowerCase();
  if (["naira", "ngn", "cngn", "₦"].includes(c)) return "CNGN";
  if (["usd", "usdt", "dollar", "dollars", "$", "usd₮"].includes(c)) return "USDT";
  throw new Error(`Unknown currency "${s}". Use "naira" or "usd".`);
};
const word = (c: Currency) => (c === "CNGN" ? "naira (cNGN)" : "USD₮");

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: "list_jobs",
    description: "List the manager's jobs with their ids, clients, budgets and status. Use it to find a job id from a client name.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "create_job",
    description:
      "Create a job when the manager says they won new work. The budget is what the client will pay, in US dollars (USD₮). Only call this once you know the client and the budget.",
    input_schema: {
      type: "object",
      properties: {
        client_name: { type: "string" },
        title: { type: "string", description: "Short description of the work, if given" },
        budget_usd: { type: "string", description: "Client's total payment in USD, digits only, e.g. \"1500\"" },
        due_date: { type: "string", description: "YYYY-MM-DD, if the manager gave a deadline" },
      },
      required: ["client_name", "budget_usd"],
    },
  },
  {
    name: "add_team_member",
    description:
      "Record that someone works on a job and what they are owed. amount_currency is the currency the MANAGER stated the amount in (\"60k naira\" → naira; \"$200\" → usd). If the manager gave no currency, ask; don't guess.",
    input_schema: {
      type: "object",
      properties: {
        job_id: { type: "integer" },
        name: { type: "string" },
        amount: { type: "string", description: "Digits only, e.g. \"60000\"" },
        amount_currency: { type: "string", enum: ["naira", "usd"] },
        role: { type: "string" },
      },
      required: ["job_id", "name", "amount", "amount_currency"],
    },
  },
  {
    name: "set_payee_details",
    description:
      "Save a team member's wallet and/or how they want to be paid. Only set currency when the manager explicitly said it (e.g. \"pay Ada in naira\"). A clue such as \"Ada is Nigerian\" is NOT enough: suggest it and ask instead. currency_evidence must quote the manager's own words.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string" },
        wallet: { type: "string", description: "Celo wallet address 0x…" },
        currency: { type: "string", enum: ["naira", "usd"] },
        currency_evidence: { type: "string", description: "The manager's exact words confirming the currency" },
      },
      required: ["name"],
    },
  },
  {
    name: "invite_payee",
    description: "Create a Telegram link the manager forwards to a team member so they confirm their own currency and wallet.",
    input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "change_amount",
    description:
      "Change what someone is owed on a job. The new amount is NOT payable until the manager approves it with a button (use request_approval kind=job_rules afterwards); the old amount is withdrawn immediately.",
    input_schema: {
      type: "object",
      properties: {
        job_id: { type: "integer" },
        name: { type: "string" },
        amount: { type: "string", description: "Digits only" },
        amount_currency: { type: "string", enum: ["naira", "usd"] },
      },
      required: ["job_id", "name", "amount", "amount_currency"],
    },
  },
  {
    name: "remove_team_member",
    description: "Remove someone from a job (only if they haven't been paid yet).",
    input_schema: {
      type: "object",
      properties: { job_id: { type: "integer" }, name: { type: "string" } },
      required: ["job_id", "name"],
    },
  },
  {
    name: "reset_payee",
    description:
      "Clear a payee's saved wallet, currency, approval and linked Telegram account so they start clean (e.g. an old test wallet). Their name and past payouts stay. Only after the manager clearly asks for it. Afterwards, collect fresh details (invite_payee or set_payee_details) and ask for approval again.",
    input_schema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "cancel_job",
    description:
      "Cancel a whole job: everything not yet paid is cancelled and the job disappears from lists; payouts already sent stay as history. Only call after the manager has clearly confirmed in this conversation that they want THIS job cancelled; if unsure which job or whether they mean it, ask first.",
    input_schema: {
      type: "object",
      properties: {
        job_id: { type: "integer" },
        manager_confirmation: { type: "string", description: "The manager's own words confirming the cancellation, quoted" },
      },
      required: ["job_id", "manager_confirmation"],
    },
  },
  {
    name: "record_client_payment",
    description:
      "Record money the client sent, in USD. Without tx_hash it's stored as REPORTED (the manager's word, not checked). With a Celo tx_hash it's checked on chain and stored as VERIFIED, or refused if the money didn't arrive. Always tell the manager which. If job_id is omitted the engine matches it to the one job expecting it, or holds it and you ask which job.",
    input_schema: {
      type: "object",
      properties: {
        amount_usd: { type: "string" },
        job_id: { type: "integer" },
        tx_hash: { type: "string", description: "Celo transaction hash, if the manager has it" },
      },
      required: ["amount_usd"],
    },
  },
  {
    name: "job_status",
    description: "Full picture of one job: team, amounts, what's paid, held and why, and what's still missing before it can be approved.",
    input_schema: { type: "object", properties: { job_id: { type: "integer" } }, required: ["job_id"] },
  },
  {
    name: "who_do_i_owe",
    description: "Everyone the manager still owes, across all jobs, with any payment status or hold reason.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "job_money",
    description: "Money summary for a job: budget, received from the client, paid out (USD₮ cost), still owed, and what's left of what was received.",
    input_schema: { type: "object", properties: { job_id: { type: "integer" } }, required: ["job_id"] },
  },
  {
    name: "wallet_balance",
    description:
      "Check the manager's payout wallet on Celo right now: USD₮, cNGN and CELO, plus whether it covers everyone still owed (naira priced at the live rate).",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "request_approval",
    description:
      "Ask the manager to approve something with a button. kind=payee shows ONE button that approves every payee whose wallet and currency are in but who isn't approved yet (on job_id if given, otherwise on all open jobs), and lists who is still waiting for details; also needed again after a wallet or currency changes. kind=job_rules approves a job's payment rules, or on an already-approved job, the amounts added or changed since. You cannot approve on the manager's behalf.",
    input_schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["payee", "job_rules"] },
        name: { type: "string", description: "Optional for kind=payee: someone the manager asked about" },
        job_id: { type: "integer", description: "Required for kind=job_rules; optional for kind=payee" },
      },
      required: ["kind"],
    },
  },
  {
    name: "prepare_payouts",
    description:
      "Work out who can be paid now on a job and why others are held. If anyone is ready, the manager gets a Pay button; nothing is sent until they tap it.",
    input_schema: { type: "object", properties: { job_id: { type: "integer" } }, required: ["job_id"] },
  },
];

type Input = Record<string, unknown>;
const str = (i: Input, k: string) => (typeof i[k] === "string" && (i[k] as string).trim() ? (i[k] as string).trim() : undefined);
const int = (i: Input, k: string) => {
  const v = i[k];
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) ? n : undefined;
};
const need = <T>(v: T | undefined, what: string): T => {
  if (v === undefined) throw new Error(`Missing ${what}`);
  return v;
};

/** Runs one tool. Returns plain JSON for the model; throws with a readable message on bad input. */
export async function runTool(ctx: ToolContext, name: string, input: Input): Promise<unknown> {
  const { db, userId } = ctx;
  switch (name) {
    case "list_jobs":
      return listJobs(db, userId).map((j) => ({
        job_id: j.id,
        client: j.client_name,
        title: j.title,
        budget: display(j.budget_amount, "USDT"),
        status: j.status,
        due: j.due_date,
      }));

    case "create_job": {
      const budget = toAtomic(need(str(input, "budget_usd"), "budget_usd"), "USDT");
      const id = createJob(db, userId, {
        clientName: need(str(input, "client_name"), "client_name"),
        title: str(input, "title"),
        budget,
        dueDate: str(input, "due_date"),
      });
      return { job_id: id, budget: display(budget, "USDT"), next: "Ask who is working on it and what each person is owed." };
    }

    case "add_team_member": {
      const jobId = need(int(input, "job_id"), "job_id");
      ownJob(db, userId, jobId);
      const name = need(str(input, "name"), "name");
      const currency = currencyOf(need(str(input, "amount_currency"), "amount_currency"));
      const amount = toAtomic(need(str(input, "amount"), "amount"), currency);
      const collaboratorId = upsertCollaborator(db, userId, { name });
      addObligation(db, jobId, { collaboratorId, amount, currency, role: str(input, "role") });
      const job = ownJob(db, userId, jobId);
      return {
        added: `${name}: ${display(amount, currency)}`,
        still_needed: missingForApproval(db, jobId),
        ...(job.status !== "draft" && { needs_approval: "This job was already approved, so this new amount isn't payable until the manager approves it (request_approval kind=job_rules)." }),
      };
    }

    case "set_payee_details": {
      const name = need(str(input, "name"), "name");
      const wallet = str(input, "wallet");
      const cur = str(input, "currency");
      const evidence = str(input, "currency_evidence");
      if (cur && !evidence) {
        throw new Error("Currency needs the manager's own words. Ask them to confirm, or send an invite so the payee chooses.");
      }
      if (!wallet && !cur) throw new Error("Nothing to save: give a wallet or a confirmed currency");
      const currency = cur ? currencyOf(cur) : undefined;
      const wasApproved = Boolean(findCollaborator(db, userId, name)?.approved_by_manager);
      upsertCollaborator(db, userId, { name, wallet, currency, source: "manager" });
      if (currency) {
        audit(db, { userId, kind: "understood", summary: `${name} is paid in ${word(currency)}`, reason: `Manager said: "${evidence}"` });
      }
      const c = findCollaborator(db, userId, name)!;
      return {
        saved: name,
        wallet: c.wallet_address,
        currency: c.currency ? word(c.currency) : "not confirmed yet",
        approved_for_payroll: Boolean(c.approved_by_manager),
        ...(wasApproved && !c.approved_by_manager && {
          approval_removed: "Their wallet or currency changed, so they're off payroll until the manager approves them again (request_approval kind=payee).",
        }),
      };
    }

    case "change_amount": {
      const jobId = need(int(input, "job_id"), "job_id");
      const name = need(str(input, "name"), "name");
      const currency = currencyOf(need(str(input, "amount_currency"), "amount_currency"));
      const amount = toAtomic(need(str(input, "amount"), "amount"), currency);
      changeObligationAmount(db, userId, jobId, name, amount, currency);
      return { changed: `${name}: now ${display(amount, currency)}`, payable: false, next: "Ask the manager to approve the change (request_approval kind=job_rules)." };
    }

    case "invite_payee": {
      const c = findCollaborator(db, userId, need(str(input, "name"), "name"));
      if (!c) throw new Error("No team member with that name yet. Add them to a job first.");
      const token = createInvite(db, c.id);
      const link = ctx.botUsername ? `https://t.me/${ctx.botUsername}?start=inv_${token}` : `start=inv_${token}`;
      return { link, tell_manager: `Forward this link to ${c.name}. They pick naira or USD₮ and send their wallet.` };
    }

    case "remove_team_member": {
      const n = cancelObligation(db, userId, need(int(input, "job_id"), "job_id"), need(str(input, "name"), "name"));
      return { removed: n };
    }

    case "reset_payee": {
      const r = resetPayee(db, userId, need(str(input, "name"), "name"));
      return { reset: true, old_wallet_removed: r.hadWallet, next: "Send a fresh invite_payee link or set new details, then request approval." };
    }

    case "cancel_job": {
      need(str(input, "manager_confirmation"), "manager_confirmation");
      const r = cancelJob(db, userId, need(int(input, "job_id"), "job_id"));
      return { cancelled: true, unpaid_lines_cancelled: r.cancelled, already_paid_kept: r.alreadyPaid };
    }

    case "record_client_payment": {
      const amount = toAtomic(need(str(input, "amount_usd"), "amount_usd"), "USDT");
      const txHash = str(input, "tx_hash");
      let verification: "reported" | "verified" = "reported";
      if (txHash) {
        if (!ctx.verifyPayment || !ctx.managerWallet) throw new Error("I can't check transactions right now; record it without the hash, as reported");
        const v = await ctx.verifyPayment(txHash, ctx.managerWallet, amount);
        if (!v.ok) throw new Error(`Not recorded: ${v.reason}.`);
        verification = "verified";
      }
      const r = recordClientPayment(db, userId, { amount, jobId: int(input, "job_id"), txHash, verification });
      if (!r.matched) {
        return { matched: false, held: true, verification, candidate_job_ids: r.candidates, ask: "Which job is this payment for?" };
      }
      const proposals = releaseHeld(db, r.jobId);
      return {
        matched: true,
        job_id: r.jobId,
        received: display(amount, "USDT"),
        verification,
        ...(verification === "reported" && { note: "Recorded as reported by the manager, not checked on chain. A Celo transaction hash would verify it." }),
        payouts_ready: proposals.filter((p) => p.status === "approved").length,
        payouts_held: proposals.filter((p) => p.status === "held").map((p) => p.reason),
      };
    }

    case "job_status": {
      const jobId = need(int(input, "job_id"), "job_id");
      ownJob(db, userId, jobId);
      const s = jobSummary(db, jobId);
      return {
        job_id: jobId,
        client: s.job.client_name,
        status: s.job.status,
        budget: display(String(s.job.budget_amount), "USDT"),
        received: display(s.received, "USDT"),
        received_verified_on_chain: display(receivedBreakdown(db, jobId).verified, "USDT"),
        received_reported_only: display(receivedBreakdown(db, jobId).reported, "USDT"),
        amounts_waiting_for_approval: s.job.status === "draft" ? [] : unapprovedAmounts(db, jobId).map((o) => `${o.name} ${display(o.amount, o.currency)}`),
        team: s.obligations.filter((o) => o.status !== "cancelled").map((o) => ({
          name: o.name,
          owed: display(o.amount, o.currency),
          status: o.status,
          wallet_set: Boolean(o.wallet_address),
          currency_confirmed: o.collab_currency ? word(o.collab_currency) : null,
          approved_for_payroll: Boolean(o.approved_by_manager),
        })),
        payments: s.payments.map((p) => ({ name: p.name, status: p.status, reason: p.hold_reason ?? p.error ?? null, tx: p.tx_hash ?? null })),
        missing_before_approval: s.job.status === "draft" ? missingForApproval(db, jobId) : [],
      };
    }

    case "who_do_i_owe":
      return openObligations(db, userId).map((o) => ({
        job_id: o.job_id,
        client: o.client_name,
        name: o.name,
        owed: display(o.amount, o.currency),
        payment: o.payment_status ?? "not prepared",
        held_because: o.hold_reason,
      }));

    case "job_money": {
      const m = jobMoney(db, userId, need(int(input, "job_id"), "job_id"));
      return {
        client: m.job.client_name,
        budget: display(m.budget, "USDT"),
        received: display(m.received, "USDT"),
        received_reported_only: display(receivedBreakdown(db, m.job.id).reported, "USDT"),
        paid_out_cost: display(m.paidOut, "USDT"),
        still_owed: [m.stillOwed.USDT > 0n ? display(m.stillOwed.USDT, "USDT") : null, m.stillOwed.CNGN > 0n ? display(m.stillOwed.CNGN, "CNGN") : null].filter(Boolean),
        left_from_received: display(m.leftFromReceived, "USDT"),
        note: "Naira still owed is converted at the live rate when paid, so its USD₮ cost isn't known yet.",
      };
    }

    case "wallet_balance": {
      if (!ctx.managerWallet || !ctx.getBalances) throw new Error("No payout wallet is set up yet, so there's no balance to check.");
      const b = await ctx.getBalances(ctx.managerWallet);
      const owed = { USDT: 0n, CNGN: 0n };
      for (const o of openObligations(db, userId)) owed[o.currency] += BigInt(o.amount);
      const nairaCost = owed.CNGN > 0n && ctx.estimateNairaCost ? await ctx.estimateNairaCost(owed.CNGN) : 0n;
      const needUsdt = nairaCost === undefined ? undefined : owed.USDT + nairaCost;
      return {
        wallet: `${ctx.managerWallet.slice(0, 6)}…${ctx.managerWallet.slice(-4)}`,
        usdt: display(b.usdt, "USDT"),
        cngn: display(b.cngn, "CNGN"),
        celo: (Number(b.celo) / 1e18).toFixed(2),
        still_owed: [owed.USDT > 0n ? display(owed.USDT, "USDT") : null, owed.CNGN > 0n ? display(owed.CNGN, "CNGN") : null].filter(Boolean),
        ...(owed.CNGN > 0n && { naira_owed_costs_about: nairaCost === undefined ? "no live price right now" : display(nairaCost, "USDT") }),
        ...(needUsdt !== undefined && {
          covers_everyone_owed: b.usdt >= needUsdt,
          ...(b.usdt < needUsdt && { short_by: display(needUsdt - b.usdt, "USDT") }),
        }),
        note: "Everyone owed across all jobs, approved or not. CELO only pays one-off Altana fees; payouts and relay fees use USD₮.",
      };
    }

    case "request_approval": {
      const kind = need(str(input, "kind"), "kind");
      if (kind === "payee") {
        const jobId = int(input, "job_id");
        if (jobId) ownJob(db, userId, jobId);
        const name = str(input, "name");
        const asked = name ? findCollaborator(db, userId, name) : undefined;
        if (name && !asked) throw new Error(`No team member called ${name}`);
        const st = payeeApprovalState(db, userId, jobId ? [jobId] : undefined);
        const waiting = st.waiting.map((w) => `${w.name} (needs ${w.missing.join(" and ")})`);
        if (!st.ready.length) {
          return {
            button_shown: false,
            nobody_ready: true,
            already_approved: asked?.approved_by_manager ? asked.name : undefined,
            still_waiting: waiting,
          };
        }
        const { batchId, label } = createApprovalBatch(db, userId, st.ready);
        ctx.actions.push({ kind: "approve_payees", batchId, label });
        return {
          button_shown: true,
          approving: st.ready.map((r) => `${r.name}: ${word(r.currency)}, ${r.wallet.slice(0, 6)}…${r.wallet.slice(-4)}`),
          still_waiting: waiting,
          tell_manager: "One tap approves everyone listed on the button.",
        };
      }
      if (kind === "job_rules") {
        const jobId = need(int(input, "job_id"), "job_id");
        const job = ownJob(db, userId, jobId);
        const gaps = missingForApproval(db, jobId);
        if (gaps.length) return { cannot_ask_yet: gaps };
        if (job.status === "draft") {
          ctx.actions.push({ kind: "approve_job", jobId, label: `✅ Approve payment rules for ${job.client_name}` });
          return { button_shown: true, tell_manager: "Tap the button to approve the rules for this job." };
        }
        const pending = unapprovedAmounts(db, jobId);
        if (!pending.length) return { already_approved: true, status: job.status };
        const list = pending.map((o) => `${o.name} ${display(o.amount, o.currency)}`).join(", ");
        ctx.actions.push({ kind: "approve_job", jobId, label: `✅ Approve changes: ${list}`.slice(0, 64) });
        return { button_shown: true, approving: list, tell_manager: "Tap the button to approve these amounts." };
      }
      throw new Error(`Unknown approval kind ${kind}`);
    }

    case "prepare_payouts": {
      const jobId = need(int(input, "job_id"), "job_id");
      const job = ownJob(db, userId, jobId);
      if (job.status === "draft") proposePayments(db, jobId);
      else releaseHeld(db, jobId);
      const s = jobSummary(db, jobId);
      const held = s.payments.filter((p) => p.status === "held").map((p) => ({ name: p.name, because: p.hold_reason }));
      const snapshot = currentPayoutSnapshot(db, jobId);
      if (!snapshot.lines.length) return { ready: [], held, button_shown: false };
      const { batchId } = createPayoutBatch(db, userId, jobId);
      const total = snapshot.lines.map((l) => `${l.name} ${display(l.amount, l.currency)}`).join(", ");
      ctx.actions.push({ kind: "pay", batchId, label: `💸 Pay ${snapshot.lines.length}: ${total}`.slice(0, 64) });
      const funds = receivedBreakdown(db, jobId);
      return {
        ready: snapshot.lines.map((l) => ({ name: l.name, amount: display(l.amount, l.currency), wallet: `${l.wallet.slice(0, 6)}…${l.wallet.slice(-4)}` })),
        held,
        button_shown: true,
        funded_by:
          funds.reported > 0n
            ? `${display(funds.reported, "USDT")} reported by the manager (not checked on chain)${funds.verified > 0n ? ` and ${display(funds.verified, "USDT")} verified` : ""}`
            : `${display(funds.verified, "USDT")} verified on chain`,
      };
    }

    default:
      throw new Error(`Unknown tool ${name}`);
  }
}
