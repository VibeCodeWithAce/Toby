/**
 * Executes APPROVED payments. Each one: re-validate → (naira: firm Textile quote) →
 * one atomic Altana intent → verify the hackathon tag → mark completed.
 * Anything unexpected marks the payment failed with the reason; nothing is retried silently.
 */
import type Database from "better-sqlite3";
import type { Address, Hex } from "viem";
import type { Session } from "@altananetwork/sdk";
import { agentExecute } from "../chain/altana.js";
import { firmUsdtToCngn, previewUsdtToCngn, reportFill } from "../chain/textile.js";
import { nairaPayoutCalls, usdtPayoutCalls } from "../chain/payout.js";
import { checkTag } from "../chain/tags.js";
import { audit, receivedFor, setPaymentState, type PayoutSnapshot } from "./jobs.js";
import { display, type Currency } from "./units.js";

type DB = Database.Database;

/** Max extra over the preview price we accept on the firm quote (1%). */
const SLIPPAGE_BPS = 100n;

type PaymentRow = {
  id: number;
  amount: string;
  currency: Currency;
  obligation_id: number;
  job_id: number;
  name: string;
  wallet_address: string;
  onchain_id: string | null;
};

export async function runApprovedPayments(
  db: DB,
  jobId: number,
  ctx: { session: Session; wallet: Address; payrollContract?: Address; snapshot?: PayoutSnapshot },
): Promise<{ paymentId: number; ok: boolean; message: string; txHash?: Hex }[]> {
  const allRows = db
    .prepare(
      `SELECT p.id, p.amount, p.currency, p.obligation_id, o.job_id, o.onchain_id, c.name, c.wallet_address
       FROM payments p JOIN obligations o ON o.id = p.obligation_id JOIN collaborators c ON c.id = o.collaborator_id
       WHERE o.job_id = ? AND p.status = 'approved' ORDER BY p.id`,
    )
    .all(jobId) as PaymentRow[];
  // With a Pay-button snapshot, pay only its lines, and only if wallet, token and amount still match it.
  const expected = new Map((ctx.snapshot?.lines ?? []).map((l) => [l.paymentId, l]));
  const rows = ctx.snapshot ? allRows.filter((r) => expected.has(r.id)) : allRows;

  // Payroll comes first and never exceeds what the client has actually paid (in USD₮ terms).
  let usdtBudget = receivedFor(db, jobId) - spentUsdt(db, jobId);
  const results = [];

  for (const p of rows) {
    const want = expected.get(p.id);
    if (want && (want.wallet !== p.wallet_address || want.amount !== p.amount || want.currency !== p.currency)) {
      results.push({ paymentId: p.id, ok: false, message: `Didn't pay ${p.name}: their details changed after you tapped Pay` });
      continue;
    }
    setPaymentState(db, p.id, "pending");
    try {
      let txHash: Hex;
      let usdtCost: bigint;
      let rfqId: string | undefined;

      if (p.currency === "CNGN") {
        const want = BigInt(p.amount);
        const preview = await previewUsdtToCngn(want);
        // The live API's preview status wording isn't pinned down; a price is what matters (as in the proven script path).
        if (preview.status === "no_quote" || !preview.takerPays) throw new Error(`No naira liquidity right now (${preview.status})`);
        const maxUsdtIn = (BigInt(preview.takerPays) * (10_000n + SLIPPAGE_BPS)) / 10_000n;
        if (maxUsdtIn > usdtBudget) throw new Error("Not enough of the client's payment left to cover this payout");

        const quote = await firmUsdtToCngn({ taker: ctx.wallet, cngnOut: want, maxUsdtIn });
        if ("status" in quote) throw new Error(`Textile gave no quote: ${quote.reason}`);

        const calls = nairaPayoutCalls({
          quote,
          payStep:
            ctx.payrollContract && p.onchain_id
              ? { kind: "contract", payrollContract: ctx.payrollContract, obligationId: p.onchain_id as Hex }
              : { kind: "direct", payee: p.wallet_address as Address },
        });
        ({ transactionHash: txHash } = await agentExecute(ctx.session, calls));
        await reportFill(quote, txHash);
        usdtCost = quote.takerPays;
        rfqId = quote.rfqId;
      } else {
        const amount = BigInt(p.amount);
        if (amount > usdtBudget) throw new Error("Not enough of the client's payment left to cover this payout");
        const calls = usdtPayoutCalls({
          payStep:
            ctx.payrollContract && p.onchain_id
              ? { kind: "contract", payrollContract: ctx.payrollContract, obligationId: p.onchain_id as Hex }
              : { kind: "direct", payee: p.wallet_address as Address, amount },
        });
        ({ transactionHash: txHash } = await agentExecute(ctx.session, calls));
        usdtCost = amount;
      }

      usdtBudget -= usdtCost;
      const { tagged, codes } = await checkTag(txHash).catch(() => ({ tagged: false, codes: [] as string[] }));
      setPaymentState(db, p.id, "completed", { txHash, usdtCost, rfqId, tagged });
      const message = `Paid ${p.name} ${display(p.amount, p.currency)}${p.currency === "CNGN" ? ` (cost ${display(usdtCost, "USDT")})` : ""}`;
      audit(db, {
        jobId,
        kind: "executed",
        summary: message,
        reason: "Covered by the job's approved rules",
        data: { paymentId: p.id, tagCodes: codes },
        txHash,
      });
      results.push({ paymentId: p.id, ok: true, message, txHash });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      setPaymentState(db, p.id, "failed", { error });
      audit(db, { jobId, kind: "failed", summary: `Couldn't pay ${p.name}`, reason: error, data: { paymentId: p.id } });
      results.push({ paymentId: p.id, ok: false, message: `Couldn't pay ${p.name}: ${error}` });
    }
  }
  return results;
}

function spentUsdt(db: DB, jobId: number): bigint {
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(CAST(COALESCE(p.usdt_cost, '0') AS INTEGER)), 0) AS s
       FROM payments p JOIN obligations o ON o.id = p.obligation_id
       WHERE o.job_id = ? AND p.status IN ('completed','pending')`,
    )
    .get(jobId) as { s: number | bigint };
  return BigInt(r.s);
}
