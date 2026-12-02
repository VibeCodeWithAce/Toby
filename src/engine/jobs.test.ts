import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryDb } from "../db/db.js";
import {
  addObligation,
  approveCollaborator,
  approveRules,
  cancelJob,
  claimApprovalBatch,
  createApprovalBatch,
  payeeApprovalState,
  resetPayee,
  claimPayoutBatch,
  createPayoutBatch,
  listJobs,
  createJob,
  ensureUser,
  missingForApproval,
  proposePayments,
  recordClientPayment,
  releaseHeld,
  setPaymentState,
  upsertCollaborator,
} from "./jobs.js";
import { toAtomic } from "./units.js";

const ADA = "0x1111111111111111111111111111111111111111";
const TUNDE = "0x2222222222222222222222222222222222222222";

function setup() {
  const db = memoryDb();
  const userId = ensureUser(db, "tg-toby", "Toby");
  const jobId = createJob(db, userId, { clientName: "Brand X", budget: toAtomic("1000", "USDT") });
  return { db, userId, jobId };
}

test("a nationality-style guess never sets currency: the agent must ask", () => {
  const { db, userId, jobId } = setup();
  const ada = upsertCollaborator(db, userId, { name: "Ada" }); // "Ada's Nigerian" -> no currency set
  addObligation(db, jobId, { collaboratorId: ada, amount: toAtomic("60000", "CNGN"), currency: "CNGN" });
  const gaps = missingForApproval(db, jobId);
  assert.ok(gaps.some((g) => g.includes("naira (cNGN) or USD₮")));
  assert.ok(gaps.some((g) => g.includes("wallet")));
  assert.ok(gaps.some((g) => g.includes("approval")));
  assert.throws(() => approveRules(db, jobId), /Still needed/);
});

test("full happy path: approve rules, client pays, payments become approved", () => {
  const { db, userId, jobId } = setup();
  const ada = upsertCollaborator(db, userId, { name: "Ada", wallet: ADA, currency: "CNGN", source: "payee" });
  const tunde = upsertCollaborator(db, userId, { name: "Tunde", wallet: TUNDE, currency: "USDT", source: "manager" });
  approveCollaborator(db, ada);
  approveCollaborator(db, tunde);
  addObligation(db, jobId, { collaboratorId: ada, amount: toAtomic("60000", "CNGN"), currency: "CNGN" });
  addObligation(db, jobId, { collaboratorId: tunde, amount: toAtomic("40", "USDT"), currency: "USDT" });

  // Before the client pays: held, with a reason.
  approveRules(db, jobId);
  const before = proposePayments(db, jobId);
  assert.ok(before.every((p) => p.status === "held" && p.reason?.includes("client")));

  const r = recordClientPayment(db, userId, { amount: toAtomic("1000", "USDT"), txHash: "0xabc" });
  assert.equal(r.matched, true);
  const after = releaseHeld(db, jobId);
  assert.deepEqual(after.map((p) => p.status), ["approved", "approved"]);
});

test("no double payment: proposing twice returns the same payment", () => {
  const { db, userId, jobId } = setup();
  const t = upsertCollaborator(db, userId, { name: "Tunde", wallet: TUNDE, currency: "USDT" });
  approveCollaborator(db, t);
  addObligation(db, jobId, { collaboratorId: t, amount: toAtomic("40", "USDT"), currency: "USDT" });
  approveRules(db, jobId);
  recordClientPayment(db, userId, { amount: toAtomic("1000", "USDT"), txHash: "0x1" });
  const first = releaseHeld(db, jobId);
  const second = proposePayments(db, jobId);
  assert.equal(first[0]!.id, second[0]!.id);
  setPaymentState(db, first[0]!.id, "completed", { txHash: "0xdone" });
  assert.equal(proposePayments(db, jobId).length, 0, "a paid obligation is never proposed again");
});

test("small naira payouts are held below Textile's minimum", () => {
  const { db, userId, jobId } = setup();
  const a = upsertCollaborator(db, userId, { name: "Ada", wallet: ADA, currency: "CNGN" });
  approveCollaborator(db, a);
  addObligation(db, jobId, { collaboratorId: a, amount: toAtomic("1000", "CNGN"), currency: "CNGN" });
  approveRules(db, jobId);
  recordClientPayment(db, userId, { amount: toAtomic("100", "USDT"), txHash: "0x2" });
  const [p] = releaseHeld(db, jobId);
  assert.equal(p!.status, "held");
  assert.match(p!.reason ?? "", /minimum/);
});

test("an unmatched client payment is held, not guessed", () => {
  const { db, userId } = setup();
  const r = recordClientPayment(db, userId, { amount: toAtomic("5000", "USDT"), txHash: "0x3" });
  assert.equal(r.matched, false);
});

test("an invalid wallet is refused", () => {
  const { db, userId } = setup();
  assert.throws(() => upsertCollaborator(db, userId, { name: "X", wallet: "0x123" }), /not a valid wallet/);
});

test("cancelling a job cancels what's unpaid, kills its open Pay button and hides it", () => {
  const { db, userId, jobId } = setup();
  const ada = upsertCollaborator(db, userId, { name: "Ada", wallet: ADA, currency: "USDT", source: "manager" });
  approveCollaborator(db, ada);
  addObligation(db, jobId, { collaboratorId: ada, amount: toAtomic("40", "USDT"), currency: "USDT" });
  approveRules(db, jobId);
  recordClientPayment(db, userId, { amount: toAtomic("1000", "USDT"), txHash: "0xabc" });
  releaseHeld(db, jobId);
  const { batchId } = createPayoutBatch(db, userId, jobId);

  const r = cancelJob(db, userId, jobId);
  assert.equal(r.cancelled, 1);
  assert.equal(claimPayoutBatch(db, userId, batchId).ok, false);
  assert.equal(listJobs(db, userId).length, 0);
  assert.throws(() => cancelJob(db, userId, jobId), /already cancelled/);
  assert.throws(() => cancelJob(db, userId + 99, jobId), /don't have/);
});

test("resetting a payee wipes their old wallet and approval but keeps the name", () => {
  const { db, userId, jobId } = setup();
  const m = upsertCollaborator(db, userId, { name: "Michiie", wallet: ADA, currency: "USDT", source: "manager" });
  approveCollaborator(db, m);
  addObligation(db, jobId, { collaboratorId: m, amount: toAtomic("4", "USDT"), currency: "USDT" });
  resetPayee(db, userId, "michiie");
  const row = db.prepare("SELECT wallet_address, currency, approved_by_manager FROM collaborators WHERE id = ?").get(m) as Record<string, unknown>;
  assert.deepEqual(row, { wallet_address: null, currency: null, approved_by_manager: 0 });
  assert.equal(upsertCollaborator(db, userId, { name: "Michiie" }), m);
  assert.throws(() => resetPayee(db, userId, "Nobody"), /don't have a payee/);
});

test("a batch Approve button skips anyone whose wallet changed after it was made", () => {
  const { db, userId, jobId } = setup();
  const a = upsertCollaborator(db, userId, { name: "Ada", wallet: ADA, currency: "CNGN", source: "payee" });
  const t = upsertCollaborator(db, userId, { name: "Tunde", wallet: TUNDE, currency: "USDT", source: "payee" });
  addObligation(db, jobId, { collaboratorId: a, amount: toAtomic("6000", "CNGN"), currency: "CNGN" });
  addObligation(db, jobId, { collaboratorId: t, amount: toAtomic("4", "USDT"), currency: "USDT" });
  const st = payeeApprovalState(db, userId, [jobId]);
  assert.equal(st.ready.length, 2);
  const { batchId, label } = createApprovalBatch(db, userId, st.ready);
  assert.match(label, /Approve 2: Ada, Tunde/);
  upsertCollaborator(db, userId, { name: "Tunde", wallet: "0x4444444444444444444444444444444444444444", source: "payee" });
  const r = claimApprovalBatch(db, userId, batchId);
  assert.ok(r.ok);
  if (r.ok) {
    assert.deepEqual(r.approved, ["Ada"]);
    assert.equal(r.skipped[0]!.name, "Tunde");
  }
  assert.equal(claimApprovalBatch(db, userId, batchId).ok, false, "a used button can't be reused");
});
