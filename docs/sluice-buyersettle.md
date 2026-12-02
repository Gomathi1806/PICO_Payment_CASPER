# Pico → Sluice, buyer-settle

Casper Forward cohort 1. Follow-up to [`sluice-crosstest.md`](./sluice-crosstest.md), run
23 Nov 2026 after Israel shipped `sluice-x402` 0.3.0 with buyer-pays-gas.

Run: `node agent/sluice-buyer.mjs --buyer-settle --ticks N` · raw data:
[`sluice-buyersettle-report.json`](./sluice-buyersettle-report.json)

## Setup

| | |
|---|---|
| Server | `https://sluice-kff3.onrender.com` (hosted) |
| Network | `casper:casper-test` |
| SDK | `sluice-x402@0.3.0`, `payGas: true` |
| Agent | public key `0166e6e8…04341`, account hash `74f57790…c93c5a` (same key as 9 Nov) |
| Gas limit | 5 CSPR per transfer (SDK default) |

Two runs: 3 ticks, then 6 ticks.

## Result: buyer-settle works

Run 1 settled **6 of 6** ticks with 0 failures, every transfer submitted by our own agent.
Run 2 settled 5 more before the agent ran out of X402 (see finding 5) — that exhaustion is
ours, not a defect in buyer-settle.

Gas per successful transfer measured **3.2665–3.2880 CSPR**, which matches the SDK's
"about 3.3 CSPR" exactly. Run 1's reported total, 19.6932 CSPR, matched the account's
on-chain balance delta to four decimal places.

## Latency: tighter, not faster

Successful phase-1 ticks, client-side, both runs pooled.

| | n | min | median | max | mean | spread | stdev |
|---|---:|---:|---:|---:|---:|---:|---:|
| exact (9 Nov, server submits) | 6 | 4,021 | 7,027 | 11,066 | 6,767 | 7,045 | 2,521 |
| buyer-settle (23 Nov, we submit) | 7 | 5,587 | 6,129 | 8,245 | 6,608 | 2,658 | 1,045 |

Mean is effectively unchanged. What changes is the **spread**: standard deviation drops from
2.5 s to 1.0 s, and the 11 s tail disappears. Submitting the transfer ourselves takes us out
of the facilitator's queue, so the tick time stops depending on someone else's batching.

For a metered service that matters more than the mean. Finding 1 of the first report argued
the real billing resolution is ~7 s because settlement dominates; buyer-settle does not lower
that floor, but it makes it predictable, which is what a price and a cap can be set against.

Caveat: n=7 against n=6, two runs on one afternoon. Directional, not conclusive.

## Finding 4 — a failed tick costs more than a successful one

A transfer that succeeds refunds its unused gas (~3.27 CSPR of the 5 CSPR limit). A transfer
that **fails on chain consumes the whole limit**, 5 CSPR, with no refund.

Run 2 reconciles exactly:

```
5 successful transfers x ~3.27 CSPR  = 16.3594
3 failed transfers     x  5.00 CSPR  = 15.0000
                                       -------
predicted                              31.3594 CSPR
measured balance delta                 31.3594 CSPR
```

So 48% of that run's gas went on transfers that moved no tokens, and failing was 1.5x the
price of succeeding. Under `exact` the facilitator absorbs this; under buyer-settle the buyer
pays to fail.

Worth a pre-flight check in the SDK: the quote states the amount, and the buyer's CEP-18
balance is one query away. Refusing to submit a transfer that cannot pay would turn 5 CSPR
of wasted gas into a free local error. Same for a gas-balance check before the first tick.

## Finding 5 — `payTick()` loses the gas of a failed transfer

`GasTracker` is documented as counting "every transfer it submits, including ones a server
refused or that failed on chain, so the totals match what left the account". That holds for
`stream()` — its summary included the full 5 CSPR of its failed tick — but not for
`payTick()`.

When `payTick()` throws, the gas is spent and there is no public way to retrieve it:
`PaidTick` never materialises and `GasTracker` is private. Measured on run 2:

| | CSPR |
|---|---:|
| actually left the account | 31.3594 |
| reported by the SDK | 21.3594 |
| difference | 10.0000 (= the two failed `payTick()` transfers at the 5 CSPR limit) |

An agent budgeting from the SDK's own numbers under-counts its spend by the full gas limit
of every failed tick. Exposing gas on the thrown error, or a `gasSinceLastCall()`, would
close it.

## What caused the failures: our own balance

Both phase-1 failures and the phase-2 failure were CEP-18 `User error: 60001`,
insufficient balance, on token `658bb84b…17e`.

The agent held **0.003406 X402**. Tick 5 asked for 0.009979. Phase 2's first tick then
*succeeded* — a new session's first tick bills almost nothing (0.000549) — and its second
failed once the amount grew past the remaining balance. That success between two failures is
what rules out any fault in buyer-settle itself.

Cumulative spend against the 9 Nov faucet grant of 0.1 X402:

| run | X402 |
|---|---:|
| 9 Nov, exact | 0.044826 |
| 23 Nov, run 1 | 0.025121 |
| 23 Nov, run 2 | 0.026647 |
| **total** | **0.096594** of 0.100000 |

This also closes one of the gaps the first report listed under "what we did not test":
behaviour when the agent's balance runs out mid-stream. It fails cleanly per tick, the gate
closes with the reason attached, and nothing is left half-paid.

## Next

- Top up the agent's X402 and re-run 6 clean ticks for a like-for-like latency set.
- Then the mainnet date, per Israel's note.

## Links

First and last successful buyer-settle transfers:

- https://testnet.cspr.live/transaction/95d83cdd43fee067dbe14341450cdcf3f3f98c260824aa5c7f2cd306b77191dd
- https://testnet.cspr.live/transaction/017491e98a3ccc1dfd68b033ee677f66bee3f4c5e91bd8175cb024ade71617e3

A failed one, for the gas evidence:

- https://testnet.cspr.live/transaction/8b8012ec09b9ff04ec236ada494833cb4786f08727873c45965c3f128d07b711
