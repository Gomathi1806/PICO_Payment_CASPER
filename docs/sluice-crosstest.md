# Pico → Sluice cross-test

Casper Forward cohort 1 cross-test, agreed with Israel (Rising Technology) on 9 Nov 2026.
Pico's buyer agent, unmodified key and signer, pointed at the hosted Sluice meter.

Run: `npm run agent:sluice` · raw data: [`sluice-crosstest-report.json`](./sluice-crosstest-report.json)

## Setup

| | |
|---|---|
| Server | `https://sluice-kff3.onrender.com` |
| Network | `casper:casper-test` |
| Agent | `0074f57790338ce156e5b346bd71d5914fdb7a6150bc73ec44a28090d29dc93c5a` (Pico's existing ed25519 agent key) |
| Funding | Sluice faucet, 0.1 X402, tx [`f3b5640a`](https://testnet.cspr.live/transaction/f3b5640ae07d94943fd6915f9270f94ce678cba95c698b95dab5203e6c0771ae) |
| SDK | `sluice-x402@0.1.0` |

## Result: it works, unmodified

8 ticks, 8 on-chain settlements, **0 failures**. Pico's existing Casper key and
`ExactCasperScheme` signer paid a resource server we did not write, with no changes to
either side. That is the interoperability claim actually demonstrated.

- Phase 1 — manual loop, `btc-usd`, 6 ticks, 0.040396 X402
- Phase 2 — `stream()` autonomous loop, `casper-blocks`, 2 ticks, 0.004430 X402, gate
  self-closed on "saw 2 distinct blocks, objective met"

Both sessions and both gate-closure decisions appear on the public `/impact` feed.
Our agent took it from 5 to 6 unique agents.

Spot-checked settlement `d08ebad1…` against a public testnet node: executed in block
9,775,843, no error, CEP-18 transfer of 208,000 units from our account hash to Lumen
Markets' `payTo`. Real.

## Finding 1 — the agent is billed for its own settlement latency

Billing is wall-clock elapsed between tick *requests*, capped at 10s. Since `payTick()`
blocks until settlement finalizes, the previous tick's settlement time lands inside the
next tick's bill.

| tick | settlement latency | billed |
|---:|---:|---:|
| 1 | 11,066 ms | 0.208 s |
| 2 | 4,411 ms | 10.000 s (capped; 13.066 s elapsed) |
| 3 | 7,026 ms | 6.128 s |
| 4 | 7,053 ms | 9.000 s |
| 5 | 4,021 ms | 9.028 s |
| 6 | 7,029 ms | 6.032 s |

Settlement latency: min 4.0s, median 7.0s, max 11.1s.

**Billed 40.396 s. Total time blocked on settlement: 40.606 s.** Essentially every second
paid for was a second spent waiting for the previous payment to clear, not a second of
consuming data. Six price points cost 40 seconds of metered time.

This is not over-billing — the meter bills less than total wall clock, and the 10s cap is
a real protection. It is a *resolution* limit: with ~7s settlements, the smallest
meaningful billing unit is ~7s, so "per-second" is per-second in units but per-7-seconds
in practice.

## Finding 2 — `tickMs` default understates the floor

The SDK defaults `tickMs: 2000` and the docs say "keep >= 1500 for testnet finality".
Measured finality was 4–11s. The 2s sleep is dwarfed by the blocking settlement, so the
knob reads as if it controls tick rate when settlement latency actually does. Suggest
documenting the observed floor, or deriving `tickMs` from a measured round-trip.

Worth considering: pipelining (issue tick N+1's challenge while N settles) would decouple
billing resolution from finality, though it changes the trust model — the agent would hold
unsettled consumption.

## Finding 3 — settlements are `Version1` transactions, not legacy deploys

`/impact` calls the field `txHash` and links `testnet.cspr.live/deploy/<hash>`. These are
Casper 2.0 `Version1` transactions: `info_get_deploy` returns **"No such deploy"**, and only
`info_get_transaction` with `{"Version1": "<hash>"}` resolves them.

Anyone writing their own verifier will reach for `info_get_deploy` first, get a clean
"no such deploy", and may conclude the feed is overstating. Suggest calling the field
`transactionHash` and linking `/transaction/<hash>`, or noting the method in the README
next to `npm run verify`.

## What we did not test

Mainnet (testnet only), concurrent sessions from one agent, behaviour when the agent's
balance runs out mid-stream, and `sluice-mcp` (SDK only).
