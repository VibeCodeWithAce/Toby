import "dotenv/config";
import { existsSync, readFileSync } from "node:fs";
import { parse as parseDotenv } from "dotenv";
import { z } from "zod";
import type { Address, Hex } from "viem";

/** Celo mainnet addresses we depend on. Sources: Textile FX address book, Altana networks page, Loops House. */
export const CELO_ADDRESSES = {
  USDT: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e" as Address,
  CNGN: "0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f" as Address,
  /** Textile FX LimitOrderReactor. Every quote also returns `quote.reactor`; we check they match. */
  TEXTILE_REACTOR: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3" as Address,
  ERC8004_REGISTRY: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" as Address,
  /** Altana KeyStore on Celo: the onchain record of which agent keys are valid. */
  ALTANA_KEYSTORE: "0x83b30935f36d6ccf9B1ec3b5E47F2866b97cd27c" as Address,
} as const;

export const CELO_CHAIN_ID = 42220;

const codeRule = /^[a-z0-9_]{1,32}$/;

const EnvSchema = z.object({
  ATTRIBUTION_CODE: z.string().regex(codeRule, "lowercase letters, digits and _ only"),
  APP_CODE: z.string().regex(codeRule).default("tobys_agent"),
  CELO_RPC_URL: z.string().url().default("https://forno.celo.org"),
  SESSION_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  TEXTILE_API_KEY: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  /** Telegram user IDs (comma-separated) allowed to move real money from the wallet. Everyone else is in demo mode. */
  MANAGER_TELEGRAM_IDS: z.string().optional(),
  DATABASE_PATH: z.string().default("./tobys-agent.db"),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | undefined;

/** Reads and validates the environment once. Throws with a readable message when something is missing. */
export function env(): Env {
  if (cached) return cached;
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid .env:\n${lines.join("\n")}`);
  }
  cached = parsed.data;
  return cached;
}

/** Telegram users whose Pay taps move real money. Empty means nobody: every account is in demo mode. */
export function liveManagerIds(e: Pick<Env, "MANAGER_TELEGRAM_IDS"> = env()): Set<string> {
  return new Set((e.MANAGER_TELEGRAM_IDS ?? "").split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s)));
}

export function isLiveManager(telegramId: string | number, e?: Pick<Env, "MANAGER_TELEGRAM_IDS">): boolean {
  return liveManagerIds(e).has(String(telegramId));
}

/** The agent's own key. The bot and the payout scripts use only this one. */
export function requireKey(name: "SESSION_PRIVATE_KEY"): Hex {
  const value = env()[name];
  if (!value) throw new Error(`${name} is not set in .env`);
  return value as Hex;
}

/**
 * Toby's admin (owner) key lives in .env.owner, read only by the owner commands (setup, grant,
 * revoke) at the moment they run. It is never put in the process environment, so the bot, the AI
 * and the agent's payout path cannot read it.
 */
export const OWNER_FILE = ".env.owner";

export function ownerKey(): Hex {
  if (!existsSync(OWNER_FILE)) {
    if (process.env.ADMIN_PRIVATE_KEY) {
      throw new Error("ADMIN_PRIVATE_KEY is still in .env. Run `npm run poc move-owner-key` to move it to .env.owner.");
    }
    throw new Error(`${OWNER_FILE} not found. Put ADMIN_PRIVATE_KEY=0x... in it.`);
  }
  const key = parseDotenv(readFileSync(OWNER_FILE)).ADMIN_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${OWNER_FILE} has no valid ADMIN_PRIVATE_KEY`);
  return key as Hex;
}

/** The bot refuses to run with the owner's key in its environment. */
export function assertNoOwnerKeyInEnv() {
  if (process.env.ADMIN_PRIVATE_KEY) {
    throw new Error(
      "ADMIN_PRIVATE_KEY is in .env, where the bot can read it. Run `npm run poc move-owner-key` to move it to .env.owner, then start the bot again.",
    );
  }
}

/** Codes sent on every transaction: our app code plus the hackathon-assigned code. */
export function attributionCodes(): string[] {
  const e = env();
  return [e.APP_CODE, e.ATTRIBUTION_CODE];
}
