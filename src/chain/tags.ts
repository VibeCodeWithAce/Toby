/**
 * Checks that a transaction will be credited by the hackathon: it must carry our
 * hackathon attribution code. Relayed Altana intents are decoded by
 * @celo/attribution-tags >= 0.7.0, which credits the intent's sender (Toby's wallet).
 */
import { createPublicClient, http, type Hex } from "viem";
import { celo } from "viem/chains";
import { verifyTx } from "@celo/attribution-tags";
import { env } from "../config.js";

export function celoClient() {
  return createPublicClient({ chain: celo, transport: http(env().CELO_RPC_URL) });
}

export async function checkTag(hash: Hex): Promise<{ tagged: boolean; codes: string[] }> {
  const decoded = await verifyTx({ client: celoClient() as never, hash });
  const codes = decoded?.codes ?? [];
  return { tagged: codes.includes(env().ATTRIBUTION_CODE), codes };
}
