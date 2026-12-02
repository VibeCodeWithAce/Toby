/**
 * Textile FX RFQ API v2 (https://fx-docs.textilecredit.com/api/v2/).
 *
 * We always ask for an EXACT-OUTPUT quote ("deliver exactly ₦60,000") so a payee gets
 * precisely what they are owed, and we check every quote before using it.
 *
 * Facts we rely on (docs + Textile team in the builder chat, 26 Nov):
 * - Minimum is about $1 of notional (≈ ₦1,440). Smaller payouts must be held.
 * - A firm quote is bound to the taker wallet and lives ~60 s (`expiresAt`).
 * - `transactions.swap` must be broadcast as returned; approve `takerPays` to `quote.reactor` first.
 * - An Altana smart account can batch approve + swap in one intent (Benoit, Textile).
 * - Test API keys don't cover Celo, so all testing is small real amounts on mainnet.
 */
import type { Address, Hex } from "viem";
import { CELO_ADDRESSES, CELO_CHAIN_ID, env } from "../config.js";

const API = "https://api.textilecredit.com/v2";
/** Docs: worst case the server holds a request ~70 s; 75 s is safe. */
const TIMEOUT_MS = 75_000;

export type FirmQuote = {
  rfqId: string;
  claimToken: string;
  sellAmount: bigint;
  buyAmount: bigint;
  feeAmount: bigint;
  takerPays: bigint;
  rateRay: bigint;
  expiresAt: Date;
  orderDeadline: Date;
  reactor: Address;
  taker: Address;
  swap: { to: Address; data: Hex; value: bigint };
};

export type NoQuote = {
  status: "no_quote";
  reason: "no_makers_online" | "no_restricted_liquidity" | "no_valid_quote" | string;
  retryAfterMs?: number;
};

export class TextileError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

function headers(): Record<string, string> {
  const key = env().TEXTILE_API_KEY;
  if (!key) {
    throw new TextileError(
      "TEXTILE_API_KEY is not set. Request a live key at app.textilecredit.com/s/api-keys (test keys don't work on Celo).",
    );
  }
  return { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => undefined)) as { data?: T; error?: unknown } | undefined;
  if (!res.ok || !json?.data) {
    throw new TextileError(`Textile ${path} failed (${res.status})`, res.status, json);
  }
  return json.data;
}

/** Indicative price while the user is deciding. Free; reserves nothing. */
export async function previewUsdtToCngn(cngnOut: bigint) {
  return post<{ status: string; sellAmount?: string; buyAmount?: string; takerPays?: string; feeAmount?: string }>(
    "/rfq/preview",
    {
      chainId: CELO_CHAIN_ID,
      sellToken: CELO_ADDRESSES.USDT,
      buyToken: CELO_ADDRESSES.CNGN,
      buyAmount: cngnOut.toString(),
    },
  );
}

/**
 * Firm, exact-output quote: deliver exactly `cngnOut` cNGN to `taker` (Toby's Altana wallet),
 * paying at most `maxUsdtIn` USD₮. Returns a validated quote or a no-quote.
 */
export async function firmUsdtToCngn(args: {
  taker: Address;
  cngnOut: bigint;
  maxUsdtIn: bigint;
}): Promise<FirmQuote | NoQuote> {
  type Raw = {
    rfqId: string;
    claimToken: string;
    status: "quoted" | "no_quote";
    reason?: string;
    retryAfterMs?: number;
    quote?: {
      sellAmount: string;
      buyAmount: string;
      feeAmount: string;
      takerPays: string;
      rateRay: string;
      expiresAt: string;
      orderDeadline: string;
      reactor: Address;
      taker: Address;
    };
    transactions?: { swap: { to: Address; data: Hex; value: string; chainId: number } };
  };

  const raw = await post<Raw>("/rfq/request", {
    chainId: CELO_CHAIN_ID,
    sellToken: CELO_ADDRESSES.USDT,
    buyToken: CELO_ADDRESSES.CNGN,
    buyAmount: args.cngnOut.toString(),
    taker: args.taker,
    // Our attribution comes from Altana's appCode on the whole intent; don't add a second tag.
    includeAttribution: false,
  });

  if (raw.status === "no_quote" || !raw.quote || !raw.transactions) {
    return { status: "no_quote", reason: raw.reason ?? "unknown", retryAfterMs: raw.retryAfterMs };
  }

  const q: FirmQuote = {
    rfqId: raw.rfqId,
    claimToken: raw.claimToken,
    sellAmount: BigInt(raw.quote.sellAmount),
    buyAmount: BigInt(raw.quote.buyAmount),
    feeAmount: BigInt(raw.quote.feeAmount),
    takerPays: BigInt(raw.quote.takerPays),
    rateRay: BigInt(raw.quote.rateRay),
    expiresAt: new Date(raw.quote.expiresAt),
    orderDeadline: new Date(raw.quote.orderDeadline),
    reactor: raw.quote.reactor,
    taker: raw.quote.taker,
    swap: {
      to: raw.transactions.swap.to,
      data: raw.transactions.swap.data,
      value: BigInt(raw.transactions.swap.value),
    },
  };

  assertQuoteIsSafe(q, { ...args, chainId: raw.transactions.swap.chainId });
  return q;
}

/** Refuse any quote that doesn't match what we asked for. A bad quote sends nothing. */
export function assertQuoteIsSafe(
  q: FirmQuote,
  expected: { taker: Address; cngnOut: bigint; maxUsdtIn: bigint; chainId: number },
): void {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (expected.chainId !== CELO_CHAIN_ID) throw new TextileError(`Quote is for chain ${expected.chainId}, not Celo`);
  if (!same(q.reactor, CELO_ADDRESSES.TEXTILE_REACTOR)) throw new TextileError(`Unexpected reactor ${q.reactor}`);
  if (!same(q.swap.to, q.reactor)) throw new TextileError("Swap transaction doesn't target the reactor");
  if (!same(q.taker, expected.taker)) throw new TextileError("Quote is bound to a different wallet");
  if (q.swap.value !== 0n) throw new TextileError("Swap must not carry native value");
  if (q.buyAmount < expected.cngnOut) throw new TextileError("Quote delivers less cNGN than requested");
  if (q.takerPays === 0n || q.buyAmount === 0n) throw new TextileError("Quote has zero amounts");
  if (q.takerPays > expected.maxUsdtIn) {
    throw new TextileError(`Quote costs ${q.takerPays} USD₮ units, above the approved maximum ${expected.maxUsdtIn}`);
  }
  if (q.expiresAt.getTime() <= Date.now() + 5_000) throw new TextileError("Quote expires too soon to execute");
}

/** Courtesy report so Textile reconciles the fill faster. Never treated as a failure. */
export async function reportFill(q: FirmQuote, txHash: Hex): Promise<void> {
  try {
    await post(`/rfq/${q.rfqId}/submit`, { txHash });
  } catch {
    /* settlement is reconciled on chain anyway */
  }
}
