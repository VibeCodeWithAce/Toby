/**
 * Turns a client payment from "reported" into "verified": reads the transaction on Celo and checks
 * that at least the stated USD₮ arrived in the manager's wallet. Read-only; sends nothing.
 */
import { erc20Abi, parseEventLogs, type Address, type Hex } from "viem";
import { CELO_ADDRESSES } from "../config.js";
import { celoClient } from "./tags.js";

export type VerifyResult = { ok: true; received: bigint } | { ok: false; reason: string };

/** Pure check over a receipt's logs, so it can be tested without the network. */
export function usdtReceivedIn(logs: { address: string; topics: readonly Hex[]; data: Hex }[], to: Address): bigint {
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: logs as never });
  let total = 0n;
  for (const t of transfers) {
    if (t.address.toLowerCase() !== CELO_ADDRESSES.USDT.toLowerCase()) continue;
    if ((t.args.to as string).toLowerCase() !== to.toLowerCase()) continue;
    total += t.args.value as bigint;
  }
  return total;
}

export async function verifyUsdtPayment(hash: string, to: Address, amount: bigint): Promise<VerifyResult> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return { ok: false, reason: "that isn't a valid transaction hash" };
  let receipt;
  try {
    receipt = await celoClient().getTransactionReceipt({ hash: hash as Hex });
  } catch {
    return { ok: false, reason: "I can't find that transaction on Celo" };
  }
  if (receipt.status !== "success") return { ok: false, reason: "that transaction failed on Celo" };
  const received = usdtReceivedIn(receipt.logs as never, to);
  if (received === 0n) return { ok: false, reason: "no USD₮ from that transaction reached your wallet" };
  if (received < amount) return { ok: false, reason: `only ${Number(received) / 1e6} USD₮ from that transaction reached your wallet` };
  return { ok: true, received };
}
