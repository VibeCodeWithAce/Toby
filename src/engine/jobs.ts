/**
 * Job engine: jobs, collaborators, obligations, client payments and payment states.
 * The single source of truth. The AI layer only PROPOSES; these functions decide what is valid.
 */
import type Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { isAddress, getAddress } from "viem";
import { MIN_NAIRA_PAYOUT, type Currency } from "./units.js";

type DB = Database.Database;

export type PaymentStatus = "proposed" | "approved" | "held" | "pending" | "completed" | "failed";

export function audit(
  db: DB,
  e: { userId?: number; jobId?: number; kind: string; summary: string; reason?: string; neededApproval?: boolean; data?: unknown; txHash?: string },
) {
  db.prepare(
    `INSERT INTO audit_events (user_id, job_id, kind, summary, reason, needed_approval, data, tx_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    e.userId ?? null,
    e.jobId ?? null,
    e.kind,
    e.summary,
    e.reason ?? null,
    e.neededApproval ? 1 : 0,
    e.data === undefined ? null : JSON.stringify(e.data, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    e.txHash ?? null,
  );
}

export function ensureUser(db: DB, telegramId: string, name?: string): number {
  const row = db.prepare("SELECT id FROM users WHERE telegram_id = ?").get(telegramId) as { id: number } | undefined;
  if (row) return row.id;
  return Number(db.prepare("INSERT INTO users (telegram_id, name) VALUES (?, ?)").run(telegramId, name ?? null).lastInsertRowid);
}

export function createJob(db: DB, userId: number, j: { clientName: string; title?: string; budget: bigint; dueDate?: string }): number {
  if (j.budget <= 0n) throw new Error("Budget must be positive");
  const id = Number(
    db
      .prepare("INSERT INTO jobs (user_id, client_name, title, budget_amount, due_date) VALUES (?, ?, ?, ?, ?)")
      .run(userId, j.clientName, j.title ?? null, j.budget.toString(), j.dueDate ?? null).lastInsertRowid,
  );
  audit(db, { userId, jobId: id, kind: "understood", summary: `New job for ${j.clientName}`, data: j });
  return id;
}

/** Adds (or finds) a collaborator. Currency is only set when someone CONFIRMED it, never inferred. */
export function upsertCollaborator(
  db: DB,
  userId: number,
  c: { name: string; wallet?: string; currency?: Currency; source?: "payee" | "manager" },
): number {
  const wallet = c.wallet ? normaliseWallet(c.wallet) : null;
  const existing = db
    .prepare("SELECT id, wallet_address, currency, approved_by_manager FROM collaborators WHERE user_id = ? AND lower(name) = lower(?)")
    .get(userId, c.name.trim()) as { id: number; wallet_address: string | null; currency: Currency | null; approved_by_manager: number } | undefined;
  if (existing) {
    const walletChanged = wallet !== null && existing.wallet_address !== null && wallet !== existing.wallet_address;
    const currencyChanged = c.currency !== undefined && existing.currency !== null && c.currency !== existing.currency;
    db.prepare(
      `UPDATE collaborators SET
         wallet_address = COALESCE(?, wallet_address),
         currency = COALESCE(?, currency),
         currency_source = COALESCE(?, currency_source)
       WHERE id = ?`,
    ).run(wallet, c.currency ?? null, c.currency ? (c.source ?? "manager") : null, existing.id);
    if (existing.approved_by_manager && (walletChanged || currencyChanged)) {
      // Money must never follow a changed wallet or currency without Toby seeing it.
      revokePayeeApproval(db, existing.id);
      audit(db, {
        userId,
        kind: "held",
        summary: `${c.name}'s ${walletChanged ? "wallet" : "currency"} changed, so they need your approval again`,
        neededApproval: true,
        data: { from: walletChanged ? existing.wallet_address : existing.currency, to: walletChanged ? wallet : c.currency, by: c.source ?? "manager" },
      });
    }
    return existing.id;
  }
  return Number(
    db
      .prepare("INSERT INTO collaborators (user_id, name, wallet_address, currency, currency_source) VALUES (?, ?, ?, ?, ?)")
      .run(userId, c.name.trim(), wallet, c.currency ?? null, c.currency ? (c.source ?? "manager") : null).lastInsertRowid,
  );
}

/** Takes a payee off payroll until Toby re-approves; any payment not yet sent to them is withdrawn. */
export function revokePayeeApproval(db: DB, collaboratorId: number) {
  db.prepare("UPDATE collaborators SET approved_by_manager = 0 WHERE id = ?").run(collaboratorId);
  db.prepare(
    `DELETE FROM payments WHERE status IN ('approved','held','proposed')
     AND obligation_id IN (SELECT id FROM obligations WHERE collaborator_id = ? AND status = 'open')`,
  ).run(collaboratorId);
}

/**
 * Wipes a payee's saved payment details (wallet, currency, approval, linked Telegram account and
 * invite link) so they start clean; their name and past payouts stay. Refused mid-payout.
 */
export function resetPayee(db: DB, userId: number, name: string): { id: number; hadWallet: string | null } {
  const c = db
    .prepare("SELECT id, wallet_address FROM collaborators WHERE user_id = ? AND lower(name) = lower(?)")
    .get(userId, name.trim()) as { id: number; wallet_address: string | null } | undefined;
  if (!c) throw new Error(`You don't have a payee called ${name}`);
  const inFlight = db
    .prepare(
      `SELECT 1 FROM payments p JOIN obligations o ON o.id = p.obligation_id
       WHERE o.collaborator_id = ? AND p.status = 'pending' LIMIT 1`,
    )
    .get(c.id);
  if (inFlight) throw new Error(`A payout to ${name} is in progress; wait for it to finish first`);
  revokePayeeApproval(db, c.id);
  db.prepare(
    `UPDATE collaborators SET wallet_address = NULL, currency = NULL, currency_source = NULL,
       telegram_id = NULL, invite_token = NULL WHERE id = ?`,
  ).run(c.id);
  db.prepare(
    `UPDATE payout_batches SET status = 'stale' WHERE status = 'open'
     AND job_id IN (SELECT job_id FROM obligations WHERE collaborator_id = ?)`,
  ).run(c.id);
  audit(db, { userId, kind: "held", summary: `Cleared ${name}'s saved payment details; they need to be set and approved again`, neededApproval: true });
  return { id: c.id, hadWallet: c.wallet_address };
}

export function normaliseWallet(w: string): string {
  if (!isAddress(w)) throw new Error(`"${w}" is not a valid wallet address`);
  return getAddress(w);
}

/** One-time token for t.me/<bot>?start=inv_<token>. */
export function createInvite(db: DB, collaboratorId: number): string {
  // Reuse an unused link, so a link already forwarded keeps working.
  const existing = db.prepare("SELECT invite_token FROM collaborators WHERE id = ?").get(collaboratorId) as { invite_token: string | null } | undefined;
  if (existing?.invite_token) return existing.invite_token;
  const token = randomBytes(9).toString("base64url");
  db.prepare("UPDATE collaborators SET invite_token = ? WHERE id = ?").run(token, collaboratorId);
  return token;
}

export function approveCollaborator(db: DB, collaboratorId: number) {
  db.prepare("UPDATE collaborators SET approved_by_manager = 1 WHERE id = ?").run(collaboratorId);
}

export function markWalletVerified(db: DB, collaboratorId: number) {
  db.prepare("UPDATE collaborators SET wallet_verified = 1 WHERE id = ?").run(collaboratorId);
}

export function addObligation(
  db: DB,
  jobId: number,
  o: { collaboratorId: number; amount: bigint; currency: Currency; role?: string; dueDate?: string },
): number {
  if (o.amount <= 0n) throw new Error("Amount must be positive");
  return Number(
    db
      .prepare("INSERT INTO obligations (job_id, collaborator_id, role, amount, currency, due_date) VALUES (?, ?, ?, ?, ?, ?)")
      .run(jobId, o.collaboratorId, o.role ?? null, o.amount.toString(), o.currency, o.dueDate ?? null).lastInsertRowid,
  );
}

type ObligationRow = {
  id: number;
  job_id: number;
  amount: string;
  currency: Currency;
  status: string;
  name: string;
  wallet_address: string | null;
  collab_currency: Currency | null;
  wallet_verified: number;
  approved_by_manager: number;
  approved_at: string | null;
  role: string | null;
};

export function obligationsFor(db: DB, jobId: number): ObligationRow[] {
  return db
    .prepare(
      `SELECT o.id, o.job_id, o.amount, o.currency, o.status, o.approved_at, o.role, c.name, c.wallet_address,
              c.currency AS collab_currency, c.wallet_verified, c.approved_by_manager
       FROM obligations o JOIN collaborators c ON c.id = o.collaborator_id
       WHERE o.job_id = ? ORDER BY o.id`,
    )
    .all(jobId) as ObligationRow[];
}

/** What's missing before Toby can approve the job's rules. The agent asks for these one at a time. */
export function missingForApproval(db: DB, jobId: number): string[] {
  const gaps: string[] = [];
  const obs = obligationsFor(db, jobId).filter((o) => o.status === "open");
  if (obs.length === 0) gaps.push("Who is working on this job, and what is each person owed?");
  for (const o of obs) {
    if (!o.wallet_address) gaps.push(`${o.name}'s wallet address`);
    if (!o.collab_currency) gaps.push(`whether ${o.name} wants naira (cNGN) or USD₮`);
    else if (o.collab_currency !== o.currency) gaps.push(`${o.name} is owed in ${o.currency} but prefers ${o.collab_currency}`);
    if (!o.approved_by_manager) gaps.push(`your approval to add ${o.name} to payroll`);
  }
  return gaps;
}

/**
 * Toby approves the job's payment rules: every open amount on it becomes payable. On a job that was
 * already approved, this approves the amounts added or changed since.
 */
export function approveRules(db: DB, jobId: number): { newlyApproved: number; firstApproval: boolean } {
  const gaps = missingForApproval(db, jobId);
  if (gaps.length) throw new Error(`Can't approve yet. Still needed: ${gaps.join("; ")}`);
  const job = db.prepare("SELECT status FROM jobs WHERE id = ?").get(jobId) as { status: string };
  const r = db
    .prepare("UPDATE obligations SET approved_at = datetime('now') WHERE job_id = ? AND status = 'open' AND approved_at IS NULL")
    .run(jobId);
  const firstApproval = job.status === "draft";
  if (firstApproval) {
    db.prepare("UPDATE jobs SET status = 'rules_approved', rules_approved_at = datetime('now') WHERE id = ?").run(jobId);
  }
  audit(db, {
    jobId,
    kind: "approved",
    summary: firstApproval ? "Toby approved the job's payment rules" : `Toby approved ${r.changes} changed amount(s)`,
    neededApproval: true,
  });
  return { newlyApproved: r.changes, firstApproval };
}

/** Amounts added or changed on an approved job that Toby hasn't approved yet. */
export function unapprovedAmounts(db: DB, jobId: number) {
  return obligationsFor(db, jobId).filter((o) => o.status === "open" && !o.approved_at);
}

/** Changes what someone is owed: the old amount is withdrawn and the new one waits for Toby's approval. */
export function changeObligationAmount(db: DB, userId: number, jobId: number, name: string, amount: bigint, currency: Currency) {
  ownJob(db, userId, jobId);
  if (amount <= 0n) throw new Error("Amount must be positive");
  const old = obligationsFor(db, jobId).find((o) => o.status === "open" && o.name.toLowerCase() === name.trim().toLowerCase());
  if (!old) throw new Error(`${name} has nothing open on job #${jobId}`);
  const live = db.prepare("SELECT status FROM payments WHERE obligation_id = ? AND status IN ('pending','completed')").get(old.id) as
    | { status: string }
    | undefined;
  if (live) throw new Error(`${name}'s payment is already ${live.status}; it can't be changed`);
  db.prepare("DELETE FROM payments WHERE obligation_id = ? AND status IN ('held','approved','proposed')").run(old.id);
  db.prepare("UPDATE obligations SET status = 'cancelled' WHERE id = ?").run(old.id);
  const collab = db.prepare("SELECT collaborator_id FROM obligations WHERE id = ?").get(old.id) as { collaborator_id: number };
  const id = addObligation(db, jobId, { collaboratorId: collab.collaborator_id, amount, currency, role: old.role ?? undefined });
  audit(db, {
    userId,
    jobId,
    kind: "proposed",
    summary: `${old.name}: change from ${old.amount} ${old.currency} to ${amount} ${currency}, waiting for approval`,
    neededApproval: true,
  });
  return id;
}

/**
 * Matches an incoming client payment to a job. Confident only when exactly one approved/active
 * job is still owed at least that amount; otherwise it's held and Toby is asked.
 */
export function recordClientPayment(
  db: DB,
  userId: number,
  p: { amount: bigint; txHash?: string; jobId?: number; verification?: "reported" | "verified" },
) {
  if (p.amount <= 0n) throw new Error("Amount must be positive");
  if (p.jobId !== undefined) ownJob(db, userId, p.jobId);
  const id = Number(
    db
      .prepare("INSERT INTO client_payments (user_id, amount, tx_hash, verification) VALUES (?, ?, ?, ?)")
      .run(userId, p.amount.toString(), p.txHash ?? null, p.verification ?? "reported").lastInsertRowid,
  );
  const candidates = p.jobId
    ? [{ id: p.jobId }]
    : (db
        .prepare(
          `SELECT j.id FROM jobs j
           WHERE j.user_id = ? AND j.status IN ('rules_approved','active')
             AND CAST(j.budget_amount AS INTEGER) - COALESCE(
               (SELECT SUM(CAST(amount AS INTEGER)) FROM client_payments WHERE job_id = j.id AND match_status = 'matched'), 0
             ) >= ?`,
        )
        // Bind as a number, not text: SQLite would compare INTEGER < TEXT and never match.
        .all(userId, p.amount) as { id: number }[]);

  if (candidates.length === 1) {
    const jobId = candidates[0]!.id;
    db.prepare("UPDATE client_payments SET job_id = ?, match_status = 'matched' WHERE id = ?").run(jobId, id);
    db.prepare("UPDATE jobs SET status = 'active' WHERE id = ? AND status = 'rules_approved'").run(jobId);
    audit(db, { userId, jobId, kind: "understood", summary: "Matched a client payment to this job", txHash: p.txHash });
    return { matched: true as const, jobId, clientPaymentId: id };
  }
  db.prepare("UPDATE client_payments SET match_status = 'held' WHERE id = ?").run(id);
  audit(db, {
    userId,
    kind: "held",
    summary: "Received a payment I couldn't match to one job",
    reason: candidates.length === 0 ? "no open job expects this amount" : `${candidates.length} jobs could match`,
    neededApproval: true,
    txHash: p.txHash,
  });
  return { matched: false as const, clientPaymentId: id, candidates: candidates.map((c) => c.id) };
}

export function receivedFor(db: DB, jobId: number): bigint {
  const r = db
    .prepare("SELECT COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS s FROM client_payments WHERE job_id = ? AND match_status = 'matched'")
    .get(jobId) as { s: number | bigint };
  return BigInt(r.s);
}

/**
 * Creates one payment per open obligation (idempotent). Approved when it fits the rules Toby
 * approved; held (with a reason) otherwise. Never creates a second live payment for an obligation.
 */
export function proposePayments(db: DB, jobId: number): { id: number; status: PaymentStatus; reason?: string }[] {
  const job = db.prepare("SELECT status FROM jobs WHERE id = ?").get(jobId) as { status: string } | undefined;
  if (!job) throw new Error(`No job ${jobId}`);
  const rulesApproved = job.status === "rules_approved" || job.status === "active";
  const funded = receivedFor(db, jobId) > 0n;

  const out: { id: number; status: PaymentStatus; reason?: string }[] = [];
  for (const o of obligationsFor(db, jobId).filter((x) => x.status === "open")) {
    const key = `obligation:${o.id}`;
    const existing = db.prepare("SELECT id, status FROM payments WHERE idempotency_key = ?").get(key) as
      | { id: number; status: PaymentStatus }
      | undefined;
    if (existing) {
      out.push(existing);
      continue;
    }

    let status: PaymentStatus = "approved";
    let reason: string | undefined;
    if (!rulesApproved) [status, reason] = ["held", "the job's rules aren't approved yet"];
    else if (!o.approved_at) [status, reason] = ["held", "you haven't approved this amount yet"];
    else if (!funded) [status, reason] = ["held", "waiting for the client's payment"];
    else if (!o.wallet_address || !o.approved_by_manager) [status, reason] = ["held", `${o.name} isn't fully set up`];
    else if (o.currency === "CNGN" && BigInt(o.amount) < MIN_NAIRA_PAYOUT)
      [status, reason] = ["held", "below the minimum naira conversion (about ₦1,500)"];

    const id = Number(
      db
        .prepare("INSERT INTO payments (obligation_id, idempotency_key, amount, currency, status, hold_reason) VALUES (?, ?, ?, ?, ?, ?)")
        .run(o.id, key, o.amount, o.currency, status, reason ?? null).lastInsertRowid,
    );
    audit(db, {
      jobId,
      kind: status === "held" ? "held" : "proposed",
      summary: `${status === "held" ? "Held" : "Ready to pay"} ${o.name}`,
      reason,
      data: { paymentId: id, obligationId: o.id },
    });
    out.push({ id, status, reason });
  }
  return out;
}

/** Re-checks held payments after something changed (client paid, payee confirmed, rules approved). */
export function releaseHeld(db: DB, jobId: number) {
  db.prepare(
    `DELETE FROM payments WHERE status = 'held' AND obligation_id IN (SELECT id FROM obligations WHERE job_id = ?)`,
  ).run(jobId);
  return proposePayments(db, jobId);
}

export function setPaymentState(
  db: DB,
  paymentId: number,
  status: PaymentStatus,
  f: { txHash?: string; rfqId?: string; usdtCost?: bigint; error?: string; tagged?: boolean } = {},
) {
  db.prepare(
    `UPDATE payments SET status = ?, tx_hash = COALESCE(?, tx_hash), rfq_id = COALESCE(?, rfq_id),
       usdt_cost = COALESCE(?, usdt_cost), error = ?, tagged = COALESCE(?, tagged), updated_at = datetime('now')
     WHERE id = ?`,
  ).run(status, f.txHash ?? null, f.rfqId ?? null, f.usdtCost?.toString() ?? null, f.error ?? null, f.tagged === undefined ? null : f.tagged ? 1 : 0, paymentId);
  if (status === "completed") {
    db.prepare("UPDATE obligations SET status = 'paid' WHERE id = (SELECT obligation_id FROM payments WHERE id = ?)").run(paymentId);
  }
  if (status === "failed") {
    // Free the idempotency slot so a deliberate retry can create a new attempt.
    db.prepare("UPDATE payments SET idempotency_key = idempotency_key || ':failed:' || id WHERE id = ?").run(paymentId);
  }
}

export function jobSummary(db: DB, jobId: number) {
  const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as Record<string, unknown> | undefined;
  if (!job) throw new Error(`No job ${jobId}`);
  const obligations = obligationsFor(db, jobId);
  const payments = db
    .prepare(
      `SELECT p.*, c.name FROM payments p JOIN obligations o ON o.id = p.obligation_id
       JOIN collaborators c ON c.id = o.collaborator_id WHERE o.job_id = ? ORDER BY p.id`,
    )
    .all(jobId) as Record<string, unknown>[];
  return { job, obligations, payments, received: receivedFor(db, jobId) };
}

/** Throws unless the job exists and belongs to this manager. Every AI tool goes through this. */
export function ownJob(db: DB, userId: number, jobId: number) {
  const job = db.prepare("SELECT * FROM jobs WHERE id = ? AND user_id = ?").get(jobId, userId) as
    | { id: number; client_name: string; title: string | null; budget_amount: string; status: string; due_date: string | null }
    | undefined;
  if (!job) throw new Error(`You don't have a job #${jobId}`);
  return job;
}

export function listJobs(db: DB, userId: number) {
  return db
    .prepare("SELECT id, client_name, title, budget_amount, status, due_date FROM jobs WHERE user_id = ? AND status != 'cancelled' ORDER BY id DESC")
    .all(userId) as { id: number; client_name: string; title: string | null; budget_amount: string; status: string; due_date: string | null }[];
}

export function findCollaborator(db: DB, userId: number, name: string) {
  return db
    .prepare("SELECT * FROM collaborators WHERE user_id = ? AND lower(name) = lower(?)")
    .get(userId, name.trim()) as
    | { id: number; name: string; wallet_address: string | null; currency: Currency | null; approved_by_manager: number; telegram_id: string | null }
    | undefined;
}

/** Removes someone from a job, only while nothing is being paid to them. */
export function cancelObligation(db: DB, userId: number, jobId: number, name: string): number {
  ownJob(db, userId, jobId);
  const rows = db
    .prepare(
      `SELECT o.id FROM obligations o JOIN collaborators c ON c.id = o.collaborator_id
       WHERE o.job_id = ? AND lower(c.name) = lower(?) AND o.status = 'open'`,
    )
    .all(jobId, name.trim()) as { id: number }[];
  if (!rows.length) throw new Error(`${name} has nothing open on job #${jobId}`);
  for (const r of rows) {
    const live = db
      .prepare("SELECT status FROM payments WHERE obligation_id = ? AND status IN ('pending','completed')")
      .get(r.id) as { status: string } | undefined;
    if (live) throw new Error(`${name}'s payment is already ${live.status}; it can't be removed`);
    db.prepare("DELETE FROM payments WHERE obligation_id = ? AND status IN ('held','approved','proposed','failed')").run(r.id);
    db.prepare("UPDATE obligations SET status = 'cancelled' WHERE id = ?").run(r.id);
  }
  audit(db, { userId, jobId, kind: "understood", summary: `Removed ${name} from the job` });
  return rows.length;
}

/**
 * Cancels a whole job: everything not yet paid is cancelled, payouts already sent stay as history,
 * and any Pay button still open for the job is made stale so it pays nothing.
 * Refused while a payout is in flight.
 */
export function cancelJob(db: DB, userId: number, jobId: number): { cancelled: number; alreadyPaid: number } {
  const job = ownJob(db, userId, jobId) as { status: string };
  if (job.status === "cancelled") throw new Error(`Job #${jobId} is already cancelled`);
  const inFlight = db
    .prepare(
      `SELECT 1 FROM payments p JOIN obligations o ON o.id = p.obligation_id
       WHERE o.job_id = ? AND p.status = 'pending' LIMIT 1`,
    )
    .get(jobId);
  if (inFlight) throw new Error(`A payout on job #${jobId} is in progress; wait for it to finish before cancelling`);
  const tx = db.transaction(() => {
    const open = db.prepare("SELECT id FROM obligations WHERE job_id = ? AND status = 'open'").all(jobId) as { id: number }[];
    for (const r of open) {
      db.prepare("DELETE FROM payments WHERE obligation_id = ? AND status IN ('held','approved','proposed','failed')").run(r.id);
      db.prepare("UPDATE obligations SET status = 'cancelled' WHERE id = ?").run(r.id);
    }
    const paid = (db.prepare("SELECT COUNT(*) AS n FROM obligations WHERE job_id = ? AND status = 'paid'").get(jobId) as { n: number }).n;
    db.prepare("UPDATE payout_batches SET status = 'stale' WHERE job_id = ? AND status = 'open'").run(jobId);
    db.prepare("UPDATE jobs SET status = 'cancelled' WHERE id = ?").run(jobId);
    return { cancelled: open.length, alreadyPaid: paid };
  });
  const out = tx();
  audit(db, { userId, jobId, kind: "understood", summary: `Cancelled the job (${out.cancelled} unpaid line(s) cancelled, ${out.alreadyPaid} already paid kept)` });
  return out;
}

// ---- payee approvals: one button for everyone who's ready ----

export type ApprovalItem = { id: number; name: string; wallet: string; currency: Currency };

/**
 * Payees on open jobs (one job, or all of the manager's) split into those ready for approval
 * (wallet and currency in, not yet approved) and those still missing details.
 */
export function payeeApprovalState(db: DB, userId: number, jobIds?: number[]) {
  const rows = db
    .prepare(
      `SELECT DISTINCT c.id, c.name, c.wallet_address, c.currency, c.approved_by_manager, o.job_id
       FROM obligations o JOIN collaborators c ON c.id = o.collaborator_id JOIN jobs j ON j.id = o.job_id
       WHERE j.user_id = ? AND o.status = 'open' AND j.status != 'cancelled' ORDER BY c.name`,
    )
    .all(userId) as { id: number; name: string; wallet_address: string | null; currency: Currency | null; approved_by_manager: number; job_id: number }[];
  const inScope = jobIds ? rows.filter((r) => jobIds.includes(r.job_id)) : rows;
  const ready = new Map<number, ApprovalItem>();
  const waiting = new Map<number, { name: string; missing: string[] }>();
  for (const r of inScope) {
    if (r.approved_by_manager) continue;
    if (r.wallet_address && r.currency) ready.set(r.id, { id: r.id, name: r.name, wallet: r.wallet_address, currency: r.currency });
    else
      waiting.set(r.id, {
        name: r.name,
        missing: [!r.currency && "how they want to be paid", !r.wallet_address && "wallet"].filter(Boolean) as string[],
      });
  }
  return { ready: [...ready.values()], waiting: [...waiting.values()], jobIds: [...new Set(inScope.map((r) => r.job_id))] };
}

/** Freezes one Approve button for these payees, exactly as shown. */
export function createApprovalBatch(db: DB, userId: number, items: ApprovalItem[]): { batchId: number; label: string } {
  if (!items.length) throw new Error("Nobody is ready to approve");
  const batchId = Number(
    db.prepare("INSERT INTO approval_batches (user_id, items) VALUES (?, ?)").run(userId, JSON.stringify(items)).lastInsertRowid,
  );
  const names = items.map((i) => i.name).join(", ");
  const label = (items.length === 1 ? `✅ Approve ${names}` : `✅ Approve ${items.length}: ${names}`).slice(0, 64);
  return { batchId, label };
}

/** The tap: approves each payee only if their wallet and currency still match what the button showed. */
export function claimApprovalBatch(
  db: DB,
  userId: number,
  batchId: number,
): { ok: true; approved: string[]; skipped: { name: string; reason: string }[] } | { ok: false; reason: string } {
  const b = db.prepare("SELECT items, status FROM approval_batches WHERE id = ? AND user_id = ?").get(batchId, userId) as
    | { items: string; status: string }
    | undefined;
  if (!b) return { ok: false, reason: "I don't recognise that Approve button." };
  if (b.status === "used") return { ok: false, reason: "That Approve button was already used." };
  const approved: string[] = [];
  const skipped: { name: string; reason: string }[] = [];
  db.transaction(() => {
    for (const it of JSON.parse(b.items) as ApprovalItem[]) {
      const c = db.prepare("SELECT wallet_address, currency, approved_by_manager FROM collaborators WHERE id = ? AND user_id = ?").get(it.id, userId) as
        | { wallet_address: string | null; currency: Currency | null; approved_by_manager: number }
        | undefined;
      if (!c) skipped.push({ name: it.name, reason: "no longer on your team" });
      else if (c.approved_by_manager) approved.push(it.name);
      else if (c.wallet_address !== it.wallet || c.currency !== it.currency)
        skipped.push({ name: it.name, reason: "their details changed after this button was made" });
      else {
        approveCollaborator(db, it.id);
        approved.push(it.name);
      }
    }
    db.prepare("UPDATE approval_batches SET status = 'used' WHERE id = ?").run(batchId);
  })();
  if (approved.length) audit(db, { userId, kind: "understood", summary: `Approved for payroll: ${approved.join(", ")}` });
  return { ok: true, approved, skipped };
}

/** Everything still owed, across all of a manager's jobs. */
export function openObligations(db: DB, userId: number) {
  return db
    .prepare(
      `SELECT o.id, o.job_id, j.client_name, c.name, o.amount, o.currency, o.role,
              (SELECT p.status FROM payments p WHERE p.obligation_id = o.id AND p.idempotency_key NOT LIKE '%:failed:%') AS payment_status,
              (SELECT p.hold_reason FROM payments p WHERE p.obligation_id = o.id AND p.idempotency_key NOT LIKE '%:failed:%') AS hold_reason
       FROM obligations o JOIN jobs j ON j.id = o.job_id JOIN collaborators c ON c.id = o.collaborator_id
       WHERE j.user_id = ? AND o.status = 'open' AND j.status != 'cancelled' ORDER BY o.job_id, o.id`,
    )
    .all(userId) as {
    id: number;
    job_id: number;
    client_name: string;
    name: string;
    amount: string;
    currency: Currency;
    role: string | null;
    payment_status: string | null;
    hold_reason: string | null;
  }[];
}

/** Money picture for one job, in USD₮ terms where the chain gives us a number. */
export function jobMoney(db: DB, userId: number, jobId: number) {
  const job = ownJob(db, userId, jobId);
  const received = receivedFor(db, jobId);
  const spent = db
    .prepare(
      `SELECT COALESCE(SUM(CAST(COALESCE(p.usdt_cost, '0') AS INTEGER)), 0) AS s
       FROM payments p JOIN obligations o ON o.id = p.obligation_id
       WHERE o.job_id = ? AND p.status = 'completed'`,
    )
    .get(jobId) as { s: number | bigint };
  const stillOwed = { USDT: 0n, CNGN: 0n } as Record<Currency, bigint>;
  for (const o of obligationsFor(db, jobId)) if (o.status === "open") stillOwed[o.currency] += BigInt(o.amount);
  const paidOut = BigInt(spent.s);
  return { job, budget: BigInt(job.budget_amount), received, paidOut, stillOwed, leftFromReceived: received - paidOut };
}

export type SnapshotLine = { paymentId: number; obligationId: number; name: string; wallet: string; currency: Currency; amount: string };
export type PayoutSnapshot = { jobId: number; lines: SnapshotLine[]; totals: Partial<Record<Currency, string>> };

/** What would be paid right now: approved payments whose amount, payee and job are all still approved. */
export function currentPayoutSnapshot(db: DB, jobId: number): PayoutSnapshot {
  const lines = db
    .prepare(
      `SELECT p.id AS paymentId, o.id AS obligationId, c.name, c.wallet_address AS wallet, p.currency, p.amount
       FROM payments p JOIN obligations o ON o.id = p.obligation_id JOIN collaborators c ON c.id = o.collaborator_id
       JOIN jobs j ON j.id = o.job_id
       WHERE o.job_id = ? AND p.status = 'approved' AND o.status = 'open' AND o.approved_at IS NOT NULL
         AND c.approved_by_manager = 1 AND c.wallet_address IS NOT NULL AND j.status IN ('rules_approved','active')
       ORDER BY p.id`,
    )
    .all(jobId) as SnapshotLine[];
  const totals: Partial<Record<Currency, string>> = {};
  for (const l of lines) totals[l.currency] = (BigInt(totals[l.currency] ?? "0") + BigInt(l.amount)).toString();
  return { jobId, lines, totals };
}

/** Freezes exactly what a Pay button covers: payees, wallets, tokens, amounts. Older open buttons go stale. */
export function createPayoutBatch(db: DB, userId: number, jobId: number): { batchId: number; snapshot: PayoutSnapshot } {
  ownJob(db, userId, jobId);
  const snapshot = currentPayoutSnapshot(db, jobId);
  if (!snapshot.lines.length) throw new Error("Nothing is ready to pay");
  db.prepare("UPDATE payout_batches SET status = 'stale' WHERE job_id = ? AND status = 'open'").run(jobId);
  const batchId = Number(
    db
      .prepare("INSERT INTO payout_batches (user_id, job_id, payment_ids, snapshot) VALUES (?, ?, ?, ?)")
      .run(userId, jobId, JSON.stringify(snapshot.lines.map((l) => l.paymentId)), JSON.stringify(snapshot)).lastInsertRowid,
  );
  return { batchId, snapshot };
}

/**
 * Checks a tapped Pay button. It pays only if it's the newest button for its job and every payee,
 * wallet, token and amount is still exactly what it showed; then it can't be used again.
 */
export function claimPayoutBatch(
  db: DB,
  userId: number,
  batchId: number,
): { ok: true; jobId: number; snapshot: PayoutSnapshot } | { ok: false; reason: string } {
  const b = db.prepare("SELECT * FROM payout_batches WHERE id = ? AND user_id = ?").get(batchId, userId) as
    | { job_id: number; snapshot: string | null; status: string }
    | undefined;
  if (!b) return { ok: false, reason: "I don't recognise that Pay button." };
  if (b.status === "used") return { ok: false, reason: "That Pay button was already used." };
  if (b.status === "stale" || !b.snapshot) return { ok: false, reason: "That Pay button is out of date. Ask me to get payroll ready again." };
  const shown = JSON.parse(b.snapshot) as PayoutSnapshot;
  const now = currentPayoutSnapshot(db, b.job_id);
  if (JSON.stringify(now) !== JSON.stringify(shown)) {
    db.prepare("UPDATE payout_batches SET status = 'stale' WHERE id = ?").run(batchId);
    return { ok: false, reason: "Something changed since that button was made (a payee, wallet or amount), so I didn't pay anything. Ask me to get payroll ready again." };
  }
  db.prepare("UPDATE payout_batches SET status = 'used' WHERE id = ?").run(batchId);
  return { ok: true, jobId: b.job_id, snapshot: shown };
}

/** Client money on a job, split by whether it was seen on Celo or only reported by Toby. */
export function receivedBreakdown(db: DB, jobId: number) {
  const rows = db
    .prepare(
      `SELECT verification, COALESCE(SUM(CAST(amount AS INTEGER)), 0) AS s FROM client_payments
       WHERE job_id = ? AND match_status = 'matched' GROUP BY verification`,
    )
    .all(jobId) as { verification: string; s: number | bigint }[];
  const get = (v: string) => BigInt(rows.find((r) => r.verification === v)?.s ?? 0);
  return { verified: get("verified"), reported: get("reported") };
}
