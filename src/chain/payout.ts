/**
 * Builds the calls for one payout. Everything runs as ONE atomic Altana intent:
 *   approve USD₮ → Textile swap (exact cNGN out) → pay the collaborator
 * If any step fails, nothing moves, so a failed swap can never leave half a payment.
 */
import { encodeFunctionData, erc20Abi, parseAbi, type Address, type Hex } from "viem";
import type { Call } from "@altananetwork/sdk";
import { CELO_ADDRESSES } from "../config.js";
import type { FirmQuote } from "./textile.js";

const payrollAbi = parseAbi(["function pay(bytes32 obligationId)"]);

function approve(token: Address, spender: Address, amount: bigint): Call {
  return { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] }) };
}

function transfer(token: Address, to: Address, amount: bigint): Call {
  return { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }) };
}

/** Pay through our payroll contract, which checks payee and amount against Toby's approved obligation. */
export function payViaContract(payrollContract: Address, obligationId: Hex): Call {
  return { to: payrollContract, data: encodeFunctionData({ abi: payrollAbi, functionName: "pay", args: [obligationId] }) };
}

/**
 * Naira payout: convert USD₮ to exactly the cNGN owed, then pay it.
 * `payStep` is either a direct cNGN transfer (proof of concept) or payroll.pay(obligationId) (product).
 */
export function nairaPayoutCalls(args: {
  quote: FirmQuote;
  payStep: { kind: "direct"; payee: Address } | { kind: "contract"; payrollContract: Address; obligationId: Hex };
}): Call[] {
  const { quote } = args;
  const calls: Call[] = [
    // USD₮-style tokens can reject approve(nonzero → nonzero), so reset first. Harmless if already 0.
    approve(CELO_ADDRESSES.USDT, quote.reactor, 0n),
    approve(CELO_ADDRESSES.USDT, quote.reactor, quote.takerPays),
    // Broadcast the swap exactly as Textile returned it (it may bundle several makers).
    { to: quote.swap.to, data: quote.swap.data, value: quote.swap.value },
  ];

  if (args.payStep.kind === "direct") {
    calls.push(transfer(CELO_ADDRESSES.CNGN, args.payStep.payee, quote.buyAmount));
  } else {
    calls.push(payViaContract(args.payStep.payrollContract, args.payStep.obligationId));
  }
  return calls;
}

/** Dollar payout: no conversion, just pay. */
export function usdtPayoutCalls(args: {
  payStep: { kind: "direct"; payee: Address; amount: bigint } | { kind: "contract"; payrollContract: Address; obligationId: Hex };
}): Call[] {
  return args.payStep.kind === "direct"
    ? [transfer(CELO_ADDRESSES.USDT, args.payStep.payee, args.payStep.amount)]
    : [payViaContract(args.payStep.payrollContract, args.payStep.obligationId)];
}
