# Toby's Agent: evidence for judges

Site: https://tobyagnt.vercel.app (live key status and receipts read from Celo) · Bot: https://t.me/TobyAgntBot

Every claim in the README maps to a Celo mainnet transaction or a saved evidence file below.
All payouts and agent actions are relayed through Altana and tagged (ERC-8021) with
`altana`, `tobys_agent` and our hackathon code `celo_0d27743c946b`.

- **Toby's Altana wallet (payer):** [`0x36C696e12A9343d193Dc446B76c77f601bC95cb4`](https://celoscan.io/address/0x36C696e12A9343d193Dc446B76c77f601bC95cb4)
- **Agent identity (ERC-8004):** agent **#10171** in the registry `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` on Celo, held by Toby's wallet, registered by the Altana SDK when the first agent key was granted. Its registration card is [tobyagnt.vercel.app/agent.json](https://tobyagnt.vercel.app/agent.json) (name, logo, site, bot, repo)
- **Relay:** Altana Orchestrator `0xAF140d0416A994Aebb3fA6212B16CE6700f09751`
- **Textile FX:** live RFQ v2 key; quotes requested with Toby's wallet as taker

## Try it yourself (demo mode)

Message **[@TobyAgntBot](https://t.me/TobyAgntBot)** on Telegram and describe a job in plain words,
e.g. *"Got a $200 job from Brand X. Ada designs the banner for ₦50,000, Tunde writes copy for $30 in USD₮."*
You can invite a friend (or yourself from a second account) as a payee, approve them and the job,
report the client payment, and tap **Pay**.

Your account is in **demo mode**: Pay shows exactly what would be sent to whom, in which currency,
but **moves no money**. Only the wallet owner's Telegram account pays for real, because the agent only
spends Toby's wallet on Toby's own approval. Every real payout is listed below with its Celoscan link.
Send `/whoami` to see which mode you're in.

## Requirements → proof

| Track requirement | Proof |
| --- | --- |
| Corridors: tagged Textile FX conversion on mainnet, inside the product flow | [₦7,000 to Dayo](#payouts) and [₦1,500](#payouts), both from the Telegram Pay button, plus [₦2,000 via script](#payouts): USD₮ → cNGN through Textile, then cNGN to the payee, in one transaction |
| Corridors: local stablecoin reaching a recipient outside the team | ₦7,000 cNGN delivered to Dayo for a README review (see [Named users](#named-users)) |
| Altana: agent acts from an Altana wallet on Celo mainnet | Every payout below is signed by the agent's session key on Toby's Altana wallet |
| Altana: session key with cap, allowlist or expiry | [Agent keys](#agent-keys): weekly USD₮ and cNGN caps, allowed contracts, expiry |
| Altana: a revoke transaction and the agent being stopped | [Revoke evidence run](#altana-revoke) |
| Both: ERC-8004 agent identity | Agent #10171 |
| Both: named user with a real job done | **Done**: three people paid for real work on the Launch kit job, see [Named users](#named-users) |

## Payouts

| When (Lagos) | Payout | Route | Transaction |
| --- | --- | --- | --- |
| 4 Dec 18:37 | ₦7,000 cNGN to Dayo (USD₮ cost $4.83) | **Telegram Pay button**, retry after no naira liquidity on 3 Dec; USD₮ → cNGN via Textile, same tx | [`0x9880ff12…595c4b61`](https://celoscan.io/tx/0x9880ff120ceab6ab57b7d37885bddae2c0b651cb0d0cc3149cdb9bed595c4b61) |
| 3 Dec 01:07 | $8 USD₮ to SOA | **Telegram Pay button** (one button for the whole team) | [`0xa21b7211…7c803674`](https://celoscan.io/tx/0xa21b7211fb0ce33db91e968469696eeca035abac353ae46a7023ab147c803674) |
| 3 Dec 01:07 | $4 USD₮ to Michiie | Same Pay button | [`0x85dd3662…cb21c187`](https://celoscan.io/tx/0x85dd3662f8af2a50698695c72470d81f8f703d23d062297f898bb9a2cb21c187) |
| 29 Nov 16:48 | ₦1,500 cNGN (USD₮ cost $1.04) | **Telegram chat → Approve → Pay button**; USD₮ → cNGN via Textile, same tx | [`0x98a05e6d…5c171188`](https://celoscan.io/tx/0x98a05e6da153bb89c424176e9b11cd5464eabae6d0683dd8f51197be5c171188) |
| 29 Nov 15:25 | ₦2,000 cNGN (USD₮ cost $1.39) | Script; USD₮ → cNGN via Textile, same tx | [`0x4f48fc39…a0400c17`](https://celoscan.io/tx/0x4f48fc395cb6a4eb61cdfb2ab8848641843358acfc04b75be4875518a0400c17) |
| 28 Nov 18:56 | $0.10 USD₮ | Telegram chat → Approve → Pay button | [`0x292444ee…84c0f28c`](https://celoscan.io/tx/0x292444ee9e2d382303964ce0254db82732e4f2e3c39643308e16f1ba84c0f28c) |
| 28 Nov 16:47 | $0.50 USD₮ | Script | [`0x177ab08e…6e890d73`](https://celoscan.io/tx/0x177ab08e5a848566609b5bbac3d2a33ce75a32c5fe2352ea2d94546d6e890d73) |

In each naira payout you can see, in one transaction: USD₮ from Toby's wallet to Textile's maker,
cNGN from the maker to Toby's wallet, then the exact cNGN amount to the payee, plus Altana's relay
fee in USD₮ and Textile's ~0.02% fee.

## Agent keys

| Key | Granted | Limits | Status |
| --- | --- | --- | --- |
| #1 | 28 Nov 16:38, [`0xfc7be818…2d7544db`](https://celoscan.io/tx/0xfc7be8180f5ea23711f4f43d0b52d6aa8912e40da663a78f6c0044602d7544db) | $10/week USD₮, ₦20,000/week cNGN, 3-day expiry | **Revoked** 29 Nov (below) |
| #2 | 29 Nov 21:03, [`0x880f3e9a…0c1da90a`](https://celoscan.io/tx/0x880f3e9adfa1805ea39bb51d716fea891f79d975b7d1b8e0340c0d1a0c1da90a) | $1,000/week USD₮, ₦500,000/week cNGN, expires 6 Dec 21:03 Lagos | **Revoked** 4 Dec 19:45 Lagos: $0.01 positive control [`0x555555a9…22d2f3`](https://celoscan.io/tx/0x555555a9f1f91e988fcb027d2360a27b9a8332e02a5d0ce81b18854dbb22d2f3), then KeyStore `KeyRevoked` [`0x5e450385…9250325`](https://celoscan.io/tx/0x5e45038535e6e0c44d0d5c05ae6346ec94aa081fd85995df3237e11449250325); the relay leg was finished with `revoke-finish`, then the same key's $0.01 retry was **refused** ("Key hash … is unknown"), wallet balance unchanged. Record: `evidence/revoke-finish-2026-12-04T18-50-46-494Z.json` |
| #3 | 4 Dec 19:58, [`0x3c2fa853…c9436976`](https://celoscan.io/tx/0x3c2fa8538ac52e9b3420c66defe51da81d775f2cbfcbe0b6fdb3f7ddc9436976) | $100/week USD₮, ₦100,000/week cNGN, expires 14 Dec 19:58 Lagos | **Active** through judging; keyId `0xde3d3855…6cfe4e70` |

All keys may call only: USD₮ `approve` (for Textile), Textile's reactor (the swap), and USD₮/cNGN
`transfer`. Relay fees are paid in USD₮.

## Altana revoke

Run with `npx tsx scripts/poc.ts revoke` on 29 Nov; full record in `evidence/revoke-*.json`.

| Step | Result | Transaction |
| --- | --- | --- |
| 1. Key #1 checked | Valid in Altana's KeyStore; expiry 1 Dec 16:38 Lagos, ~44 h away, so expiry can't explain step 5 | |
| 2. Positive control: key #1 pays $0.01 | Succeeded (20:00:43 UTC) | [`0xdefc1387…15f7eba3`](https://celoscan.io/tx/0xdefc1387802ab7ee2d13c833959ce449ee9df7599fca337375e4127615f7eba3) |
| 3. Toby revokes key #1 with his own owner key | Succeeded (20:00:51 UTC) | [`0x8e28ba3c…6208dde7`](https://celoscan.io/tx/0x8e28ba3c3b6b15956b33d9f47be37ed0733e99f22aa5ead746e5dbc56208dde7) |
| 4. KeyStore read again | Key #1 **invalid** | |
| 5. **Same key**, same $0.01 payment | **Refused** by Altana (the key is unknown to the wallet); balances unchanged | none (refused) |

The revoke is signed with Toby's owner key, which the bot cannot read: it lives in `.env.owner`,
loaded only by the owner commands, and the bot refuses to start if that key is in its environment.

## Live Telegram tests (29 Nov)

| Test | Result |
| --- | --- |
| Payee saved as USD₮, Toby says "pay in naira" | Agent asked before switching; flagged ₦100 as below the ₦1,500 minimum |
| Increase an approved amount (₦1,500 → ₦1,800) | Held until Toby tapped Approve changes |
| Change an approved payee's wallet, then back | Payee taken off payroll until re-approved, both times |
| Client payment with no hash | Recorded as reported; stated at payout |
| A hash with no USD₮ arriving; a payment in CELO | Both refused, with reasons |
| Tap a Pay button after an amount changed | Refused; nothing paid |
| Naira payout through the Pay button | ₦1,500 delivered ([tx](https://celoscan.io/tx/0x98a05e6da153bb89c424176e9b11cd5464eabae6d0683dd8f51197be5c171188)) |

## Testing phase vs traction

The four payouts from 28–29 Nov went to `0x527e4e91b2BA81559B4D1165BEC844737ED8ADe9`, a friend outside the team
whose wallet we never funded, and were **tests**. They prove execution; we don't count them as
independent-user traction. The Launch kit payouts (3–4 Dec) are payments to named people for real work.

## Named users

**The Launch kit job (3–4 Dec).** To launch toby. we needed a graphic, a README review and a post on X,
so we ran the job through toby. itself: one job message in Telegram, one Approve button for the people
who were ready, an invite for the third, client payment recorded, then one Pay button for all three.

| User | Task | Paid | Wallet | Transaction | Confirmation |
| --- | --- | --- | --- | --- | --- |
| SOA | Designed the toby. launch graphic | $8 USD₮ | `0x130B…bcb50` | [`0xa21b…3674`](https://celoscan.io/tx/0xa21b7211fb0ce33db91e968469696eeca035abac353ae46a7023ab147c803674) | Confirmed receipt |
| Michiie | Quote retweet announcing toby. on X | $4 USD₮ | `0x94c4…cEFa6` | [`0x85dd…c187`](https://celoscan.io/tx/0x85dd3662f8af2a50698695c72470d81f8f703d23d062297f898bb9a2cb21c187) | Confirmed receipt |
| Dayo | Reviewed this repo's README | ₦7,000 cNGN (bought with $4.83 USD₮ on Textile FX) | `0xB3d3…02fe7` | [`0x9880…4b61`](https://celoscan.io/tx/0x9880ff120ceab6ab57b7d37885bddae2c0b651cb0d0cc3149cdb9bed595c4b61) | Confirmed receipt |

How the details were collected: SOA and Dayo sent their wallets to Toby, who typed them into the chat;
toby. still asked which currency each wanted rather than guessing. Michiie's details came through
his invite link; for the demo recording that step was done on a second phone with the wallet Michiie gave us.

Dayo's first attempt on 3 Dec stopped with "no naira liquidity": Textile had no quote, so nothing was
sent and the payout stayed owed. The retry on 4 Dec went through. That is the intended behaviour: no
firm quote, no money moves.

## Verify it yourself

```bash
npm install
ATTRIBUTION_CODE=celo_0d27743c946b npx tsx scripts/poc.ts verify 0x98a05e6da153bb89c424176e9b11cd5464eabae6d0683dd8f51197be5c171188
```

`verify` reads the transaction from Celo and decodes its ERC-8021 attribution tags; it needs no keys.
To check the code: `ATTRIBUTION_CODE=celo_test1234 npm test` (38 tests, no network).

## Honest limits

See the README's [Known limits](README.md#known-limits): the hosted bot pays from Toby's wallet, with other accounts in demo mode until the signing page in [Many managers, one bot](README.md#many-managers-one-bot) is live; recipient
limits enforced by the app plus Toby's approval, not onchain; reported client payments are on
Toby's word; the owner key is a local file in this demo, where real managers would use a passkey.
