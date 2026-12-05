/**
 * Proof of concept on Celo mainnet (small real amounts). Proves the three risky pieces:
 *   1. a tagged, relayed Altana payment is credited (attribution)
 *   2. a Textile USD₮ → cNGN exact-naira swap from an Altana wallet
 *   3. cNGN reaching an OUTSIDE wallet, then revoke stopping the agent
 *
 * Run on YOUR machine (keys never leave it):
 *   npx tsx scripts/poc.ts new-key            # twice: ADMIN_PRIVATE_KEY goes in .env.owner, SESSION_PRIVATE_KEY in .env
 *   npx tsx scripts/poc.ts move-owner-key     # moves ADMIN_PRIVATE_KEY out of .env (where the bot could read it) into .env.owner
 *   npx tsx scripts/poc.ts setup              # creates Toby's Altana wallet; prints address to fund
 *   npx tsx scripts/poc.ts grant <days> <usd/week> <naira/week>   # e.g. grant 7 15 30000
 *   npx tsx scripts/poc.ts pay-naira 0xPayee 2000
 *   npx tsx scripts/poc.ts pay-usdt 0xPayee 1
 *   npx tsx scripts/poc.ts verify 0xTxHash
 *   npx tsx scripts/poc.ts revoke [payee]     # evidence run: key works → owner revokes → same key refused
 *   npx tsx scripts/poc.ts revoke-finish      # finish a revoke whose relay leg didn't confirm, then show the refusal
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import { privateKeyToAddress } from "viem/accounts";
import { encodeFunctionData, type Address, type Hex } from "viem";
import { CELO_ADDRESSES, env, ownerKey, OWNER_FILE, requireKey } from "../src/config.js";
import {
  adminFromKey,
  altana,
  agentExecute,
  createAdminWallet,
  grantAgentSession,
  isAgentKeyValidOnchain,
  loadSession,
  sessionKeyId,
  newPrivateKey,
  revokeAgentSession,
  saveSession,
} from "../src/chain/altana.js";
import { firmUsdtToCngn, previewUsdtToCngn, reportFill } from "../src/chain/textile.js";
import { nairaPayoutCalls, usdtPayoutCalls } from "../src/chain/payout.js";
import { checkTag, celoClient } from "../src/chain/tags.js";
import { display, toAtomic, verifyDecimals } from "../src/engine/units.js";
import { normaliseWallet } from "../src/engine/jobs.js";
import { getBalances } from "../src/chain/balance.js";

const EVIDENCE = "evidence";
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
const when = (unix: number) => `${new Date(unix * 1000).toISOString()} (Lagos ${new Date(unix * 1000).toLocaleString("en-GB", { timeZone: "Africa/Lagos" })})`;
function saveEvidence(name: string, data: unknown): string {
  mkdirSync(EVIDENCE, { recursive: true });
  const file = `${EVIDENCE}/${name}-${stamp()}.json`;
  writeFileSync(file, JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  return file;
}

const SECRETS = ".secrets";
const WALLET_FILE = `${SECRETS}/wallet.json`;
const SESSION_FILE = `${SECRETS}/session.json`;

function walletAddress(): Address {
  if (!existsSync(WALLET_FILE)) throw new Error("Run `setup` first");
  return (JSON.parse(readFileSync(WALLET_FILE, "utf8")) as { address: Address }).address;
}

function session() {
  if (!existsSync(SESSION_FILE)) throw new Error("Run `grant` first");
  return loadSession(readFileSync(SESSION_FILE, "utf8"), requireKey("SESSION_PRIVATE_KEY"));
}

async function report(hash: Hex) {
  console.log(`  tx: https://celoscan.io/tx/${hash}`);
  const { tagged, codes } = await checkTag(hash);
  console.log(`  tag codes: ${codes.join(", ") || "(none found)"}`);
  console.log(tagged ? `  ✅ carries ${env().ATTRIBUTION_CODE}` : `  ⚠️ hackathon code not found — paste the hash into Loops House's Verify box`);
}

async function main() {
  const [cmd, a1, a2] = process.argv.slice(2);
  mkdirSync(SECRETS, { recursive: true });

  switch (cmd) {
    case "new-key":
      console.log(newPrivateKey());
      console.log("Agent key → .env as SESSION_PRIVATE_KEY. Owner key → .env.owner as ADMIN_PRIVATE_KEY. Never share or commit either.");
      return;

    case "setup": {
      const { wallet } = await createAdminWallet(ownerKey());
      writeFileSync(WALLET_FILE, JSON.stringify({ address: wallet.address }, null, 2));
      console.log(`Toby's Altana wallet: ${wallet.address}`);
      console.log("Fund it with: ~21 CELO (KeyStore fees: wallet + agent key) and a few USD₮ on Celo");
      console.log(`USD₮ on Celo: ${CELO_ADDRESSES.USDT}`);
      console.log("Known bug #174: don't leave a new wallet without a first transaction for long.");
      return;
    }

    case "move-owner-key": {
      const envText = existsSync(".env") ? readFileSync(".env", "utf8") : "";
      const line = envText.split(/\r?\n/).find((l) => l.trim().startsWith("ADMIN_PRIVATE_KEY="));
      if (!line) {
        console.log(existsSync(OWNER_FILE) ? "Already done: .env has no owner key and .env.owner exists." : "No ADMIN_PRIVATE_KEY found in .env.");
        return;
      }
      if (existsSync(OWNER_FILE) && readFileSync(OWNER_FILE, "utf8").includes("ADMIN_PRIVATE_KEY=")) {
        throw new Error(".env.owner already has an owner key. Check it matches, then delete the ADMIN_PRIVATE_KEY line from .env by hand.");
      }
      appendFileSync(OWNER_FILE, `${line.trim()}\n`);
      writeFileSync(".env", envText.split(/\r?\n/).filter((l) => !l.trim().startsWith("ADMIN_PRIVATE_KEY=")).join("\n"));
      ownerKey(); // confirms the moved key reads back correctly
      console.log("Moved ADMIN_PRIVATE_KEY from .env to .env.owner. The bot can no longer read the owner's key.");
      return;
    }

    case "grant": {
      const [days, usd, ngn] = [a1, a2, process.argv[5]];
      if (!days || !usd || !ngn) throw new Error("Usage: grant <days> <usd per week> <naira per week>   e.g. grant 7 15 30000");
      const limits = { days: Number(days), usdtPerWeek: toAtomic(usd, "USDT"), cngnPerWeek: toAtomic(ngn, "CNGN") };
      if (!(limits.days > 0 && limits.days <= 30)) throw new Error("days must be between 1 and 30");
      await verifyDecimals(celoClient() as never);
      const admin = adminFromKey(ownerKey(), walletAddress());
      const sessionKey = requireKey("SESSION_PRIVATE_KEY");
      const result = await grantAgentSession({ admin, sessionKey, limits });
      writeFileSync(SESSION_FILE, saveSession(result));
      const s = loadSession(readFileSync(SESSION_FILE, "utf8"), sessionKey);
      const info = {
        tx: result.transactionHash,
        wallet: walletAddress(),
        agentKeyAddress: privateKeyToAddress(sessionKey),
        keyId: sessionKeyId(s),
        expires: when(s.expiry),
        caps: { usdtPerWeek: display(limits.usdtPerWeek, "USDT"), cngnPerWeek: display(limits.cngnPerWeek, "CNGN") },
        allowed: "USD₮ approve, Textile reactor, USD₮/cNGN transfers",
        validOnchain: await isAgentKeyValidOnchain(walletAddress(), s),
      };
      console.log("Agent key granted.");
      console.log(JSON.stringify(info, null, 2));
      console.log(`Saved: ${saveEvidence("grant", info)}`);
      console.log("Restart the bot so it uses this key (it prints the key it's using on start).");
      return;
    }

    case "pay-naira": {
      const payee = normaliseWallet(a1 ?? "") as Address;
      const want = toAtomic(a2 ?? "2000", "CNGN");
      const preview = await previewUsdtToCngn(want);
      console.log(`Preview: ${display(want, "CNGN")} costs about ${preview.takerPays ? display(preview.takerPays, "USDT") : "?"}`);
      if (!preview.takerPays) throw new Error(`No preview: ${preview.status}`);
      const maxUsdtIn = (BigInt(preview.takerPays) * 101n) / 100n;
      const quote = await firmUsdtToCngn({ taker: walletAddress(), cngnOut: want, maxUsdtIn });
      if ("status" in quote) throw new Error(`No quote: ${quote.reason}`);
      console.log(`Firm: ${display(quote.buyAmount, "CNGN")} for ${display(quote.takerPays, "USDT")} (rfq ${quote.rfqId})`);
      const res = await agentExecute(session(), nairaPayoutCalls({ quote, payStep: { kind: "direct", payee } }));
      await reportFill(quote, res.transactionHash);
      console.log(`Paid ${display(quote.buyAmount, "CNGN")} to ${payee}`);
      await report(res.transactionHash);
      return;
    }

    case "pay-usdt": {
      const payee = normaliseWallet(a1 ?? "") as Address;
      const amount = toAtomic(a2 ?? "1", "USDT");
      const res = await agentExecute(session(), usdtPayoutCalls({ payStep: { kind: "direct", payee, amount } }));
      console.log(`Paid ${display(amount, "USDT")} to ${payee}`);
      await report(res.transactionHash);
      return;
    }

    case "set-agent-uri": {
      // Points ERC-8004 agent #10171 at toby.'s own registration card (name, logo, site, bot, repo).
      // Sent from Toby's wallet with the owner key, through Altana, so it carries our attribution tag.
      const agentId = 10171n;
      const uri = a1 ?? "https://tobyagnt.vercel.app/agent.json";
      const registryAbi = [
        { type: "function", name: "setAgentURI", stateMutability: "nonpayable", inputs: [{ name: "agentId", type: "uint256" }, { name: "newURI", type: "string" }], outputs: [] },
        { type: "function", name: "tokenURI", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ type: "string" }] },
        { type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ type: "address" }] },
      ] as const;
      const registry = CELO_ADDRESSES.ERC8004_REGISTRY;
      const wallet = walletAddress();
      console.log(`1. Checking the new card resolves: ${uri}`);
      const res = await fetch(uri);
      if (!res.ok) throw new Error(`The card URL returned ${res.status}. Deploy the site first, then run this again.`);
      const card = (await res.json()) as { name?: string; registrations?: { agentId: number }[] };
      if (card.name !== "toby." || !card.registrations?.some((r) => r.agentId === 10171)) throw new Error("The card at that URL is not toby.'s card for agent #10171.");
      console.log(`   ✅ card found: "${card.name}"`);
      const client = celoClient();
      const owner = await client.readContract({ address: registry, abi: registryAbi, functionName: "ownerOf", args: [agentId] });
      if (owner.toLowerCase() !== wallet.toLowerCase()) throw new Error(`Agent #10171 is owned by ${owner}, not this wallet (${wallet}).`);
      console.log(`2. Agent #10171 is owned by Toby's wallet ${wallet}`);
      const before = await client.readContract({ address: registry, abi: registryAbi, functionName: "tokenURI", args: [agentId] });
      console.log(`   current card: ${before.slice(0, 60)}…`);
      console.log("3. Updating the card (owner key, via Altana)");
      const admin = adminFromKey(ownerKey(), wallet);
      const data = encodeFunctionData({ abi: registryAbi, functionName: "setAgentURI", args: [agentId, uri] });
      const r = await altana().execute({ wallet: admin.wallet, signer: admin.signer, calls: [{ to: registry, data }], feeToken: CELO_ADDRESSES.USDT });
      const tx = (r as { transactionHash?: Hex }).transactionHash;
      if (r.status !== "CONFIRMED" && !tx) throw new Error(`Update did not confirm: status=${r.status}`);
      console.log(`   ✅ https://celoscan.io/tx/${tx}`);
      const after = await client.readContract({ address: registry, abi: registryAbi, functionName: "tokenURI", args: [agentId] });
      console.log(`4. Registry now says: ${after}`);
      if (tx) { const t = await checkTag(tx); console.log(`   attribution tag: ${t.tagged ? "yes " + t.codes.join(", ") : "NOT FOUND"}`); }
      console.log("   8004scan may take a while to refresh its cached view.");
      return;
    }

    case "verify":
      await report(a1 as Hex);
      return;

    case "revoke": {
      // Evidence run (reviewer's sequence): the key works → the owner revokes → the SAME key is refused.
      const wallet = walletAddress();
      const s = session();
      const payee = (a1 ? normaliseWallet(a1) : wallet) as Address;
      const amount = toAtomic("0.01", "USDT");
      const pay = () => agentExecute(s, usdtPayoutCalls({ payStep: { kind: "direct", payee, amount } }));
      const now = Math.floor(Date.now() / 1000);
      const ev: Record<string, unknown> = {
        wallet,
        agentKeyAddress: privateKeyToAddress(requireKey("SESSION_PRIVATE_KEY")),
        keyId: sessionKeyId(s),
        expires: when(s.expiry),
        checkedAt: when(now),
        testPayment: { payee, amount: display(amount, "USDT") },
      };

      console.log("1. The agent key before revoking");
      console.log(`   agent key ${ev.agentKeyAddress}, keyId ${ev.keyId}`);
      console.log(`   expires ${ev.expires}; now ${ev.checkedAt}`);
      if (s.expiry <= now + 600) throw new Error("This key expires within 10 minutes; a refusal would prove nothing. Grant a fresh key first.");
      ev.validBefore = await isAgentKeyValidOnchain(wallet, s);
      console.log(`   Altana KeyStore says valid: ${ev.validBefore}`);
      if (!ev.validBefore) throw new Error("KeyStore already says this key is invalid; nothing to demonstrate.");

      console.log("2. Positive control: the agent pays $0.01 with this key");
      const ok = await pay();
      ev.beforeRevokePaymentTx = ok.transactionHash;
      console.log(`   ✅ paid: https://celoscan.io/tx/${ok.transactionHash}`);

      console.log("3. Toby revokes the key with his own admin key");
      const admin = adminFromKey(ownerKey(), wallet);
      const r = await revokeAgentSession({ admin, session: s });
      const revokeTx = r.transactionHash ?? r.legs?.map((l) => (l as { transactionHash?: string }).transactionHash).find(Boolean);
      ev.revokeStatus = r.status;
      ev.revokeTx = revokeTx;
      console.log(`   status ${r.status}: https://celoscan.io/tx/${revokeTx}`);
      if (r.status !== "revoked") throw new Error(`Revoke did not complete: ${JSON.stringify(r.legs)}`);

      ev.validAfter = await isAgentKeyValidOnchain(wallet, s);
      console.log(`4. Altana KeyStore says valid now: ${ev.validAfter}`);

      console.log("5. The SAME key tries the same $0.01 payment");
      const before = await getBalances(payee === wallet ? wallet : payee);
      const walletBefore = await getBalances(wallet);
      try {
        const bad = await pay();
        ev.afterRevoke = { refused: false, tx: bad.transactionHash };
        console.log(`   ❌ UNEXPECTED: it went through: ${bad.transactionHash}`);
      } catch (e) {
        ev.afterRevoke = { refused: true, error: (e as Error).message };
        console.log(`   ✅ refused: ${(e as Error).message}`);
      }
      const after = await getBalances(payee === wallet ? wallet : payee);
      const walletAfter = await getBalances(wallet);
      ev.balancesAroundRefusedAttempt = {
        payeeUsdt: { before: display(before.usdt, "USDT"), after: display(after.usdt, "USDT") },
        walletUsdt: { before: display(walletBefore.usdt, "USDT"), after: display(walletAfter.usdt, "USDT") },
        unchanged: before.usdt === after.usdt && walletBefore.usdt === walletAfter.usdt,
      };
      console.log(`   balances unchanged: ${(ev.balancesAroundRefusedAttempt as { unchanged: boolean }).unchanged}`);
      console.log(`Saved: ${saveEvidence("revoke", ev)}`);
      console.log("Next: npm run poc new-key → new SESSION_PRIVATE_KEY in .env → npm run poc grant <days> <usd> <naira> → restart the bot.");
      return;
    }

    case "revoke-finish": {
      // Finishes a revoke whose relay leg didn't confirm (e.g. the Altana relay was unreachable).
      // revokeSession only acts on what is still pending, so this is safe to run more than once.
      const wallet = walletAddress();
      const s = session();
      const payee = (a1 ? normaliseWallet(a1) : wallet) as Address;
      const amount = toAtomic("0.01", "USDT");
      const pay = () => agentExecute(s, usdtPayoutCalls({ payStep: { kind: "direct", payee, amount } }));
      const ev: Record<string, unknown> = {
        wallet,
        agentKeyAddress: privateKeyToAddress(requireKey("SESSION_PRIVATE_KEY")),
        keyId: sessionKeyId(s),
        expires: when(s.expiry),
        checkedAt: when(Math.floor(Date.now() / 1000)),
        note: "Finishing an earlier revoke whose relay leg did not confirm",
      };
      console.log("1. Where the revoke stands");
      console.log(`   agent key ${ev.agentKeyAddress}, keyId ${ev.keyId}`);
      ev.validBefore = await isAgentKeyValidOnchain(wallet, s);
      console.log(`   Altana KeyStore says valid: ${ev.validBefore}`);

      console.log("2. Toby finishes the revoke with his own admin key (only pending legs are sent)");
      const admin = adminFromKey(ownerKey(), wallet);
      const r = await revokeAgentSession({ admin, session: s });
      const txs = [r.transactionHash, ...(r.legs ?? []).map((l) => (l as { transactionHash?: string }).transactionHash)].filter(Boolean);
      ev.revokeStatus = r.status;
      ev.revokeTxs = [...new Set(txs)];
      console.log(`   status ${r.status}`);
      for (const t of ev.revokeTxs as string[]) console.log(`   https://celoscan.io/tx/${t}`);
      if (r.status !== "revoked") throw new Error(`Revoke still not complete: ${JSON.stringify(r.legs)}. Check your connection and run this again.`);

      ev.validAfter = await isAgentKeyValidOnchain(wallet, s);
      console.log(`3. Altana KeyStore says valid now: ${ev.validAfter}`);

      console.log("4. The SAME key tries a $0.01 payment");
      const walletBefore = await getBalances(wallet);
      try {
        const bad = await pay();
        ev.afterRevoke = { refused: false, tx: bad.transactionHash };
        console.log(`   ❌ UNEXPECTED: it went through: ${bad.transactionHash}`);
      } catch (e) {
        ev.afterRevoke = { refused: true, error: (e as Error).message };
        console.log(`   ✅ refused: ${(e as Error).message}`);
      }
      const walletAfter = await getBalances(wallet);
      ev.walletUsdtUnchanged = walletBefore.usdt === walletAfter.usdt;
      console.log(`   wallet balance unchanged: ${ev.walletUsdtUnchanged}`);
      console.log(`Saved: ${saveEvidence("revoke-finish", ev)}`);
      console.log("Next: npm run poc new-key → new SESSION_PRIVATE_KEY in .env → npm run poc grant <days> <usd> <naira> → restart the bot.");
      return;
    }

    default:
      console.log("Commands: new-key | move-owner-key | setup | grant <days> <usd/week> <naira/week> | pay-naira <wallet> <naira> | pay-usdt <wallet> <usd> | verify <hash> | revoke [payee] | revoke-finish");
  }
}

main().catch((e) => {
  console.error(`\n✖ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
