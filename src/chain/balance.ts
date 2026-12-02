/** Read-only wallet balances on Celo: USD₮, cNGN and CELO. Sends nothing. */
import { erc20Abi, type Address } from "viem";
import { CELO_ADDRESSES } from "../config.js";
import { celoClient } from "./tags.js";
import { previewUsdtToCngn } from "./textile.js";

export type Balances = { usdt: bigint; cngn: bigint; celo: bigint };

export async function getBalances(wallet: Address): Promise<Balances> {
  const c = celoClient();
  const [usdt, cngn, celo] = await Promise.all([
    c.readContract({ address: CELO_ADDRESSES.USDT, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
    c.readContract({ address: CELO_ADDRESSES.CNGN, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
    c.getBalance({ address: wallet }),
  ]);
  return { usdt, cngn, celo };
}

/** About how much USD₮ a naira amount costs right now (Textile preview). Undefined if no quote. */
export async function estimateNairaCostUsdt(cngn: bigint): Promise<bigint | undefined> {
  if (cngn <= 0n) return 0n;
  try {
    const p = await previewUsdtToCngn(cngn);
    return p.status !== "no_quote" && p.takerPays ? BigInt(p.takerPays) : undefined;
  } catch {
    return undefined;
  }
}
