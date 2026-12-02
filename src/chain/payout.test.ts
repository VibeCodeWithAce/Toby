import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, erc20Abi, type Address, type Hex } from "viem";
import { nairaPayoutCalls } from "./payout.js";
import { assertQuoteIsSafe, type FirmQuote } from "./textile.js";
import { CELO_ADDRESSES } from "../config.js";

const WALLET = "0x3333333333333333333333333333333333333333" as Address;
const PAYEE = "0x4444444444444444444444444444444444444444" as Address;

function quote(over: Partial<FirmQuote> = {}): FirmQuote {
  return {
    rfqId: "rfq_1",
    claimToken: "c",
    sellAmount: 42_000_000n,
    buyAmount: 60_000_000_000n,
    feeAmount: 8_000n,
    takerPays: 41_700_000n,
    rateRay: 1n,
    expiresAt: new Date(Date.now() + 50_000),
    orderDeadline: new Date(Date.now() + 55_000),
    reactor: CELO_ADDRESSES.TEXTILE_REACTOR,
    taker: WALLET,
    swap: { to: CELO_ADDRESSES.TEXTILE_REACTOR, data: "0xdeadbeef" as Hex, value: 0n },
    ...over,
  };
}

const expected = { taker: WALLET, cngnOut: 60_000_000_000n, maxUsdtIn: 42_000_000n, chainId: 42220 };

test("payout is approve(0) → approve(takerPays) → swap → transfer exact cNGN to the payee", () => {
  const calls = nairaPayoutCalls({ quote: quote(), payStep: { kind: "direct", payee: PAYEE } });
  assert.equal(calls.length, 4);
  const a0 = decodeFunctionData({ abi: erc20Abi, data: calls[0]!.data! });
  const a1 = decodeFunctionData({ abi: erc20Abi, data: calls[1]!.data! });
  assert.deepEqual(a0.args, [CELO_ADDRESSES.TEXTILE_REACTOR, 0n]);
  assert.deepEqual(a1.args, [CELO_ADDRESSES.TEXTILE_REACTOR, 41_700_000n]);
  assert.equal(calls[2]!.to, CELO_ADDRESSES.TEXTILE_REACTOR);
  const t = decodeFunctionData({ abi: erc20Abi, data: calls[3]!.data! });
  assert.equal(calls[3]!.to, CELO_ADDRESSES.CNGN);
  assert.deepEqual(t.args, [PAYEE, 60_000_000_000n]);
});

test("safe quote passes", () => assert.doesNotThrow(() => assertQuoteIsSafe(quote(), expected)));

const bad: [string, Partial<FirmQuote>, Partial<typeof expected>?][] = [
  ["wrong reactor", { reactor: PAYEE, swap: { to: PAYEE, data: "0x", value: 0n } }],
  ["swap to another contract", { swap: { to: PAYEE, data: "0x", value: 0n } }],
  ["bound to another wallet", { taker: PAYEE }],
  ["short payout", { buyAmount: 59_000_000_000n }],
  ["too expensive", { takerPays: 43_000_000n }],
  ["native value", { swap: { to: CELO_ADDRESSES.TEXTILE_REACTOR, data: "0x", value: 1n } }],
  ["about to expire", { expiresAt: new Date(Date.now() + 1_000) }],
  ["zero amounts", { takerPays: 0n }],
  ["wrong chain", {}, { chainId: 56 }],
];
for (const [name, q, e] of bad) {
  test(`unsafe quote refused: ${name}`, () => assert.throws(() => assertQuoteIsSafe(quote(q), { ...expected, ...e })));
}
