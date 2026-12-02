import { erc20Abi, formatUnits, parseUnits } from "viem";
import { CELO_ADDRESSES } from "../config.js";

export type Currency = "USDT" | "CNGN";

/**
 * Token decimals on Celo. USD₮ on Celo uses 6. cNGN's decimals are checked on chain at
 * startup by verifyDecimals(); if they differ, startup stops rather than paying wrong amounts.
 */
export const DECIMALS: Record<Currency, number> = { USDT: 6, CNGN: 6 };

export const TOKEN: Record<Currency, `0x${string}`> = {
  USDT: CELO_ADDRESSES.USDT,
  CNGN: CELO_ADDRESSES.CNGN,
};

/** Textile's floor is about $1 of notional (≈ ₦1,440). We hold naira payouts under this. */
export const MIN_NAIRA_PAYOUT = parseUnits("1500", DECIMALS.CNGN);

export const toAtomic = (human: string, c: Currency) => parseUnits(human.replace(/[,₦$\s]/g, ""), DECIMALS[c]);
export const toHuman = (atomic: bigint | string, c: Currency) => formatUnits(BigInt(atomic), DECIMALS[c]);

export function display(atomic: bigint | string, c: Currency): string {
  const n = Number(toHuman(atomic, c));
  return c === "CNGN"
    ? `₦${n.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`
    : `$${n.toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
}

export async function verifyDecimals(client: { readContract: (a: never) => Promise<unknown> }): Promise<void> {
  for (const c of Object.keys(TOKEN) as Currency[]) {
    const onchain = (await client.readContract({ address: TOKEN[c], abi: erc20Abi, functionName: "decimals" } as never)) as number;
    if (Number(onchain) !== DECIMALS[c]) {
      throw new Error(`${c} has ${onchain} decimals on chain but the app assumes ${DECIMALS[c]}. Fix DECIMALS before paying anyone.`);
    }
  }
}
