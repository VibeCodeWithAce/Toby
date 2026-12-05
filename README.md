# Toby's Agent

**An operations agent in Telegram for Nigerian freelancers and independent managers.**
Toby describes work in plain words ("Got a $1,500 job from Brand X. Ada does graphics for 60k
naira, Tunde writes for $200"). The agent turns it into a job, onboards the team, tracks who is
owed what, records client payments, and pays everyone on Celo in **naira (cNGN)** or **USD₮**,
converting through **Textile FX**, but only when Toby taps Approve and Pay.

**Site:** https://tobyagnt.vercel.app · **Bot:** https://t.me/TobyAgntBot · **Evidence:** [JUDGES.md](JUDGES.md)

**Used for real:** toby. paid for its own launch. SOA ($8 USD₮, launch graphic), Michiie ($4 USD₮, a post on X)
and Dayo (₦7,000 cNGN, README review) were paid on Celo mainnet from one Telegram job, details in
[JUDGES.md → Named users](JUDGES.md#named-users).

Built for **Agents Open for Business** (Loops House × Celo), entered in **Stablecoin Corridors**
(Textile FX) and **Altana Agent Wallets**.

> **For judges:** every claim below has a mainnet transaction in [JUDGES.md](JUDGES.md).

## What it does

| Toby says or taps | The agent |
| --- | --- |
| Describes a job in a sentence | Creates the job, adds each person and amount, asks for what's missing **one question at a time** |
| "Ada is Nigerian" | Suggests naira but **doesn't decide**: saves a currency only from Toby's own words, or the payee's choice |
| "Send Tunde an invite" | Gives a Telegram link; Tunde taps Naira or USD₮ and pastes his wallet; Toby is notified with an Approve button |
| "Brand X paid $750" | Records it as **reported**, or with a Celo transaction hash, checks it on chain and marks it **verified** |
| "Who do I owe?" / "How's Brand X?" / "What's my balance?" | Answers from the records and the live wallet, with naira priced at the live Textile rate |
| "Get payroll ready" → **Pay** | Shows exactly who gets what; one tap pays everyone in one transaction (USD₮ → cNGN via Textile for naira payees) |
| (after Pay) | Messages each payee who joined by invite: "You've been paid ₦1,500 … " with the transaction link |

## Safety: who decides what

The agent can read everything and record what Toby says. **It cannot approve a payee, approve a
job's rules, or move money.** For those it shows a button, and only Toby's tap acts.

| Action | Authority |
| --- | --- |
| Draft a job; record team, amounts, payee details | The agent, from what Toby or the payee says |
| Save a payee's currency | Toby's own words (quoted as evidence) or the payee choosing |
| Approve a payee, a job's rules, or any later change (new person, amount, wallet or currency) | Toby's button tap; changes aren't payable until approved |
| Record a client payment | No hash: **reported**. Celo hash: checked on chain and **verified**, or refused |
| Send money | Toby's Pay tap. Each Pay button freezes every payee, wallet, token and amount it shows; if anything changes it pays nothing |
| Limits on the agent's key (onchain, Altana) | Weekly USD₮ and cNGN caps, expiry, allowed contracts |
| Stop the agent | Toby revokes its key onchain with his own owner key ([evidence](JUDGES.md#altana-revoke)) |

**What's enforced where.** Payee and amount rules are enforced by this app plus Toby's approval.
Onchain, the agent's Altana key is bounded by spend caps, expiry, allowed contracts and revoke,
**not** by recipient. We don't claim onchain recipient restrictions. Toby's owner key is kept in
a separate file the bot cannot read; the bot refuses to start if it can.

## How money moves

```
Toby (Telegram) ──▶ agent (Claude) ──▶ job engine (rules, approvals, snapshots) ──▶ Pay tap
                                                                                        │
             one Altana intent, signed by the agent's capped key, tagged for Celo ◀─────┘
             ├─ naira payee:  approve USD₮ → Textile RFQ swap (exact ₦ out) → send cNGN
             └─ dollar payee: send USD₮
```

- **Toby owns the wallet** (Altana, EIP-7702, non-custodial). The agent holds a session key with
  weekly caps and an expiry; Toby can revoke it in one transaction.
- **Every payment traces** to a job → obligation → payment; each obligation can be paid once.
- **Every transaction is tagged** (ERC-8021) with our app code and our hackathon code through
  Altana SDK 1.2.0's `appCode`; we check each one with `@celo/attribution-tags` 0.7.0.
- **Agent identity:** ERC-8004 agent #10171 on Celo, registered by the Altana SDK at grant time.

## Many managers, one bot

Every manager runs on their own wallet and their own capped agent key. toby. never pools money or
pays one manager's team from another's wallet.

1. **Start in Telegram.** Anyone can message [@TobyAgntBot](https://t.me/TobyAgntBot) and run the
   whole flow (jobs, team, invites, approvals, Pay). Until a wallet is connected, Pay shows exactly
   what would be sent and moves nothing.
2. **Connect a wallet.** toby. sends a one-time link to a signing page. The manager creates an
   Altana passkey wallet there (`createPasskeyWallet`). The passkey stays on their device; toby.
   never sees it.
3. **Set the agent's limits.** On the same page the manager approves the agent key's weekly USD₮
   and naira caps, allowed contracts and expiry (`grantSession`). Each manager gets their own agent
   key, stored encrypted and tied to their Telegram account. It's granted with `register: false`,
   so the wallet itself enforces the caps and expiry, and the manager pays the one-time KeyStore fee
   once (for the wallet), not twice.
4. **Fund it.** USD₮ for payroll, plus CELO for the wallet's one-time KeyStore registration.
5. **Pay.** Same approvals, same frozen Pay buttons; payouts come only from that manager's wallet.
   Jobs, teams, payees and history are already kept separate per Telegram account.
6. **Renew or stop.** One passkey tap on the signing page renews the key or revokes it; a revoked
   key is refused on Celo, as shown on mainnet ([evidence](JUDGES.md#altana-revoke)).

## Layout

| Path | What |
| --- | --- |
| `src/chain/altana.ts` | Wallet, agent session (grant / save / load / revoke), atomic execute |
| `src/chain/textile.ts` | Textile FX RFQ v2: preview, exact-output firm quote, quote safety checks |
| `src/chain/payout.ts` | Builds the approve → swap → pay calls |
| `src/chain/tags.ts` | Verifies the hackathon tag on a transaction |
| `src/engine/jobs.ts` | Jobs, collaborators, obligations, client payments, payment states, audit log |
| `src/engine/executor.ts` | Runs approved payments and records results |
| `src/db/schema.sql` | The financial data model (SQLite) |
| `src/agent/tools.ts` | The agent's tools over the engine; approvals and payments only as buttons |
| `src/agent/brain.ts` | Conversation loop, history, system prompt, Anthropic adapter |
| `src/bot/main.ts` | Telegram: plain-language chat, approval/pay buttons, fallback commands |
| `src/chain/verify.ts`, `src/chain/balance.ts` | Reads Celo: client-payment verification, wallet balances |
| `contracts/PayrollGuard.sol` | Draft, not deployed or used (see Known limits) |
| `scripts/poc.ts` | Owner and proof-of-concept commands: setup, grant, pay, verify, revoke (evidence run) |
| `evidence/` | JSON records written by `grant` and `revoke` |

## Run the proof of concept (on your own machine)

Needs Node 20+, about **21 CELO** (Altana's one-time KeyStore fees for the wallet and the agent key) and **a few USD₮ on Celo**.

```bash
npm install
cp .env.example .env
npx tsx scripts/poc.ts new-key      # owner key → .env.owner as ADMIN_PRIVATE_KEY (never in .env)
npx tsx scripts/poc.ts new-key      # agent key → .env as SESSION_PRIVATE_KEY
# also set ATTRIBUTION_CODE (from Loops House) and TEXTILE_API_KEY (live key) in .env

npx tsx scripts/poc.ts setup        # prints Toby's wallet address: fund it with CELO + USD₮
npx tsx scripts/poc.ts grant 7 15 30000   # agent key: 7 days, $15/week, ₦30,000/week (choose your own)
npx tsx scripts/poc.ts pay-naira 0xOutsideWallet 2000
npx tsx scripts/poc.ts verify 0xTxHash
npx tsx scripts/poc.ts revoke       # evidence run: key pays $0.01 → owner revokes → same key refused
```

**Owner key vs agent key.** Toby's owner (admin) key lives only in `.env.owner`, which only
`setup`, `grant` and `revoke` read, at the moment they run. The bot, the agent and the payout path
see only the agent's key, and the bot refuses to start if the owner's key is in its environment.
(Older setups: `npx tsx scripts/poc.ts move-owner-key` moves it out of `.env`.)

**Revoke evidence.** `revoke` checks the key is valid and not about to expire, has it make a $0.01
payment, revokes it with the owner's key, reads Altana's KeyStore to confirm the key is now invalid,
then has the **same key** retry the payment and records the refusal and unchanged balances. Each
run (and each `grant`) writes a JSON record to `evidence/` for JUDGES.md.

Pay to a wallet **outside the team** that we did not fund; only those count as real users.

## Run the bot

```bash
# In .env: TELEGRAM_BOT_TOKEN (from @BotFather) and ANTHROPIC_API_KEY (console.anthropic.com).
# MANAGER_TELEGRAM_IDS: your Telegram ID (send /whoami to the bot). Only these accounts pay for real;
# everyone else gets demo mode, where Pay is simulated and no money moves.
# Optional: ANTHROPIC_MODEL (default claude-haiku-5-5, with prompt caching). Run the grant step above first.
npm run bot
```

Then just talk to it in Telegram, for example:

> Got a $1,500 job from Brand X, two weeks. Ada does graphics for 60k naira, Tunde writes content for $200.

The agent creates the job, adds Ada and Tunde, and asks for what's missing one thing at a time
(wallets, how each wants to be paid). It suggests a currency from clues but only saves one when you
say it, or it gives you an invite link so the payee picks. Ask "who do I owe?", "how's Brand X?" or
"Brand X just paid $750" any time, or "what's my balance?" (USD₮, cNGN and CELO in the payout
wallet, and whether it covers everyone you owe; `/balance` gives the plain numbers).

See [Safety: who decides what](#safety-who-decides-what) for what the agent can and can't do.

The slash commands still work as a fallback: `/newjob`, `/addpayee`, `/invite`, `/setpayee`,
`/approvepayee`, `/approve`, `/received`, `/payout`, `/status`.

## Tests

```bash
ATTRIBUTION_CODE=celo_test1234 npm test     # 44 tests, no network (the agent layer is tested with a scripted model)
npm run typecheck
```

## Known limits

Honest status as of 1 Dec 2026.

- **Connected wallets.** The hosted bot pays from Toby's wallet; other accounts run in demo mode
  until the signing page (see [Many managers, one bot](#many-managers-one-bot)) is live.
- **Recipient limits are app-level.** Enforced by the engine plus Toby's approval, not onchain
  (see Safety). The agent's key may also approve USD₮ for any spender and call Textile's reactor,
  which the naira swap needs; Altana's call permissions can't restrict those arguments.
  A payroll contract that enforces payee, amount and price onchain is the fix (`PayrollGuard.sol`
  is an early draft, not deployed; Textile requires the taker to hold the USD₮, so it would need a float).
- **Client payments without a hash** are recorded as reported, on Toby's word, and labelled so.
  Automatic detection of incoming USD₮ isn't built.
- **Owner key in a local file.** For this demo Toby's owner key lives in `.env.owner` on the same
  machine (read only by owner commands). Real managers would sign with a passkey in their browser.
- Textile's minimum is about $1 (≈ ₦1,440); smaller naira payouts are held.
- Bank cash-out from cNGN isn't available on Celo yet; payees cash out through an exchange.
- Altana KeyStore registration costs about 8.6 CELO per key. Our two agent keys were registered
  (`register: true`, so third parties can check them, as in the revoke evidence); new managers'
  keys skip it and pay only the wallet's own registration.

## Roadmap

1. Signing page and per-manager agent keys (see [Many managers, one bot](#many-managers-one-bot)).
2. Automatic detection of client payments.
3. Onchain payroll contract (payee, amount, rate floor) under the agent's key.
4. Pricing: 0.5% of each payroll run, taken in USD₮.
5. A small fine-tuned model trained on consented Toby's Agent conversations, for lower cost.
