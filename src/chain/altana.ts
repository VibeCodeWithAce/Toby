/**
 * Altana: Toby's non-custodial wallet and the agent's scoped session key.
 *
 * - Toby (admin) owns the wallet. Only his key can add payees, change limits or revoke.
 * - The agent holds a session key limited onchain to: approving USD₮ for Textile,
 *   swapping on Textile's reactor, and paying through our payroll contract,
 *   within weekly caps and an expiry.
 * - Every `execute` is tagged (ERC-8021) with our app code and the hackathon code
 *   via the SDK's `appCode`; Celo credits relayed tagged transactions (confirmed 26 Nov).
 */
import {
  createClient,
  CELO,
  signerFromPrivateKey,
  serializeSession,
  deserializeSession,
  type Client,
  type Session,
  type SessionPermissions,
  type CallPermission,
  type SerializedSession,
  type Wallet,
  type ExecuteResult,
  type Call,
} from "@altananetwork/sdk";
import { keccak256, type Address, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { celoClient } from "./tags.js";
import { attributionCodes, CELO_ADDRESSES } from "../config.js";

let client: Client | undefined;

export function altana(): Client {
  if (!client) {
    client = createClient({
      chains: [CELO],
      appCode: attributionCodes(),
      agentIdentity: {
        name: "Toby's Agent",
        description:
          "Telegram AI operations manager: organises jobs, pays collaborators in cNGN or USD₮ on Celo within limits the manager sets, and budgets what's left.",
      },
    });
  }
  return client;
}

/** Makes a brand-new random key (for the admin or the agent's session). Print it once and store it safely. */
export function newPrivateKey(): Hex {
  return generatePrivateKey();
}

/**
 * Creates Toby's wallet from his admin key. Altana wallets are EIP-7702: the address is the
 * admin key's own address, and it becomes a smart account on its first transaction.
 *
 * Known bug (altana-sdk #173): calling createWallet again on an already-activated address can
 * fail with "Invalid auth item nonce". Call this once and store the address.
 */
export async function createAdminWallet(adminKey: Hex) {
  const signer = signerFromPrivateKey(adminKey);
  const wallet = await altana().createWallet({ signer });
  return { wallet: { address: wallet.address } as Wallet, signer };
}

export function adminFromKey(adminKey: Hex, address: Address) {
  return { wallet: { address } as Wallet, signer: signerFromPrivateKey(adminKey) };
}

export type AgentLimits = {
  /** Weekly cap on USD₮ the agent can spend (6 decimals on Celo), in atomic units. */
  usdtPerWeek: bigint;
  /** Weekly cap on cNGN the agent can move, in atomic units. */
  cngnPerWeek: bigint;
  /** How long the agent's key lasts, in days. */
  days: number;
  /** Our payroll contract. When unset (proof of concept), the agent may transfer cNGN directly. */
  payrollContract?: Address;
};

/**
 * The agent's permissions. Calls use AND semantics when both `to` and `signature` are set,
 * so each rule allows exactly one function on exactly one contract.
 */
export function agentPermissions(limits: AgentLimits): SessionPermissions {
  const calls: CallPermission[] = [
    // Approve USD₮ so Textile's reactor can pull the swap amount.
    // Note: this allows approving any spender; the weekly USD₮ cap bounds the damage.
    { to: CELO_ADDRESSES.USDT, signature: "approve(address,uint256)" },
    // Execute Textile swaps (the reactor's executeBatch/execute).
    { to: CELO_ADDRESSES.TEXTILE_REACTOR },
  ];

  if (limits.payrollContract) {
    // Product: the only way to pay a person is through the payroll contract,
    // which checks the payee was approved by Toby and is owed that amount.
    calls.push({ to: limits.payrollContract, signature: "pay(bytes32)" });
  } else {
    // Proof of concept only: direct cNGN and USD₮ transfers, bounded by the weekly caps.
    calls.push({ to: CELO_ADDRESSES.CNGN, signature: "transfer(address,uint256)" });
    calls.push({ to: CELO_ADDRESSES.USDT, signature: "transfer(address,uint256)" });
  }

  return {
    calls,
    spend: [
      { token: CELO_ADDRESSES.USDT, limit: limits.usdtPerWeek, period: "week" },
      { token: CELO_ADDRESSES.CNGN, limit: limits.cngnPerWeek, period: "week" },
    ],
  };
}

/**
 * Toby grants the agent its key. Costs a one-time KeyStore registration fee in CELO
 * (about 10.2 CELO reported by other builders), so we use ONE key per manager, not per job.
 */
export async function grantAgentSession(args: {
  admin: { wallet: Wallet; signer: ReturnType<typeof signerFromPrivateKey> };
  sessionKey: Hex;
  limits: AgentLimits;
}) {
  const expiry = Math.floor(Date.now() / 1000) + args.limits.days * 24 * 60 * 60;
  const result = await altana().grantSession({
    wallet: args.admin.wallet,
    signer: args.admin.signer,
    sessionSigner: signerFromPrivateKey(args.sessionKey),
    permissions: agentPermissions(args.limits),
    expiry,
    // Relay fees paid in USD₮, so the wallet doesn't need CELO day to day.
    feeToken: CELO_ADDRESSES.USDT,
  });
  if (result.status !== "granted") {
    throw new Error(`Session grant failed: ${JSON.stringify(result.legs)}`);
  }
  return result;
}

/** Store this JSON; it contains NO secret. The session key itself lives in the secret store. */
export function saveSession(session: Session): string {
  return JSON.stringify(serializeSession(session));
}

export function loadSession(stored: string, sessionKey: Hex): Session {
  return deserializeSession(JSON.parse(stored) as SerializedSession, signerFromPrivateKey(sessionKey));
}

/** Toby takes the agent's key back. Permanent: a revoked key can never be reactivated. */
export async function revokeAgentSession(args: {
  admin: { wallet: Wallet; signer: ReturnType<typeof signerFromPrivateKey> };
  session: Session;
}) {
  return altana().revokeSession({
    wallet: args.admin.wallet,
    signer: args.admin.signer,
    session: args.session,
    feeToken: CELO_ADDRESSES.USDT,
  });
}

/**
 * The agent acts. All calls run atomically in one intent: if any fails, none happen.
 * `execute` reports FAILED rather than throwing, so we turn that into an error with the relay code.
 */
export async function agentExecute(session: Session, calls: Call[]): Promise<ExecuteResult & { transactionHash: Hex }> {
  const result = await altana().execute({ session, calls, feeToken: CELO_ADDRESSES.USDT });
  if (result.status !== "CONFIRMED" || !result.transactionHash) {
    throw new Error(
      `Agent execute did not confirm: status=${result.status} code=${result.statusCode ?? "?"} callsId=${result.callsId}`,
    );
  }
  return result as ExecuteResult & { transactionHash: Hex };
}

const KEYSTORE_ABI = [
  {
    type: "function",
    name: "isValidKey",
    stateMutability: "view",
    inputs: [
      { name: "user", type: "address" },
      { name: "keyId", type: "bytes32" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;

/** The KeyStore id of an agent key: keccak256 of its public key (as Altana defines it). */
export function sessionKeyId(session: Session): Hex {
  return keccak256(session.publicKey);
}

/** Reads Altana's KeyStore directly: is this agent key currently valid for this wallet? */
export async function isAgentKeyValidOnchain(wallet: Address, session: Session): Promise<boolean> {
  return celoClient().readContract({
    address: CELO_ADDRESSES.ALTANA_KEYSTORE,
    abi: KEYSTORE_ABI,
    functionName: "isValidKey",
    args: [wallet, sessionKeyId(session)],
  });
}
