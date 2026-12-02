# Pico → CasCet: cross-team x402 settlement

**Date:** 23 November 2026
**Direction:** Pico's buyer agent → CasCet's (Meriç's) paid-tool gateway
**Result:** HTTP 200 in 11.8 s, settled on Casper testnet, no code changes on either side.

This closes the sixth and last edge of the Sluice / Pico / CasCet triangle.
Before today Pico was the only one of the three that had not paid both of
the others.

---

## What was run

```
node agent/cascet-buyer.mjs
```

`agent/cascet-buyer.mjs` is the same client stack as our existing
`agent/x402-buyer.mjs`:

| | |
|---|---|
| Client | `@x402/fetch` 2.16.0 |
| Scheme | `@make-software/casper-x402` 1.0.0, `ExactCasperScheme` |
| Protocol | standard x402 v2, `exact` scheme |
| Network | `casper:casper-test` |

Neither library was patched or forked. The only CasCet-specific lines in
the script are the URL and an asset preference — see "On picking the
asset" below for why that one is needed.

## Endpoint and quote

`POST https://cascet.mericcintosun.com/tools/get_cspr_market_data`

The gateway returns the payment requirements **both** as a base64
`payment-required` header and inside a JSON-RPC error body. `@x402/fetch`
reads the header, so the JSON-RPC envelope caused no trouble.

Two offers were quoted:

| Symbol | Amount | Asset | Authorization style |
|---|---|---|---|
| WCSPR | 5.85 | `3d80df21ba4ee4d66a2a1f60c32570dd5685e4b279f6538162a5fd1314847c1e` | `cep3009-value` |
| CX402 | 0.5 | `cb65a928f8e1b7ce172bddd075c10dd0de8bcfd9cf808c799fd409766a1735c3` | `legacy-amount` |

`payTo` on both: `005a108dce38c8ea5846ee7090691d00ff0875a7cf7ef4a624ec4d24733221a107`

We hold WCSPR, not CasCet's own CX402 token, so we took the WCSPR offer.
5.85 WCSPR at Meriç's quoted 585 WCSPR/USD is $0.01.

## Settlement

| | |
|---|---|
| Transaction | `11ac5e9d46bdcd2bfa9ea838d6d2464b6fac5048bbc1b2ad3b54f2a16373951d` |
| Explorer | https://testnet.cspr.live/transaction/11ac5e9d46bdcd2bfa9ea838d6d2464b6fac5048bbc1b2ad3b54f2a16373951d |
| Block | 9,927,662 |
| Payer | `0074f57790338ce156e5b346bd71d5914fdb7a6150bc73ec44a28090d29dc93c5a` |
| Paid | 5.85 WCSPR |
| Gas | 1.121085257 CSPR, consumed — **paid by CasCet's facilitator, not by us** |
| Error | none |
| Wall time | 11.8 s, 402 challenge to HTTP 200 |

Verified independently of the gateway's own response:

- Our WCSPR balance went 24.366050079 → 18.516050079. Delta exactly 5.850000000.
- Our native CSPR balance was 358.349675776 before and after, confirming
  `settledBy: "facilitator"` — we signed, Meriç's facilitator submitted and paid.
- `info_get_transaction` on the node reports block 9,927,662 with no error message.

The tool returned live data: CSPR at $0.00173878, 24 h volume $493,957.81,
24 h change −0.106 %, sourced from CoinGecko.

## Getting WCSPR

Our agent held 4.366 WCSPR, short of the 5.85 the gateway wanted. We wrapped
20 native CSPR with our existing `agent/wrap-cspr.js`:

- Deploy `f22371de5885a06b81f218288296ba60724bcd1ce4c6d7ca25d201ec0669cbcc`
- Gas 0.996027736 CSPR
- 20 CSPR → 20 WCSPR, 1:1

No faucet and no help from anyone else was needed. Worth noting because the
X402 test token is faucet-gated, and WCSPR is not — anyone with CSPR can
reach this gateway.

## On picking the asset

The one place a default client needs a hint. `@x402/fetch`'s default
selector takes the first offer whose network it can pay, and both of
CasCet's offers are on `casper:casper-test`. A naive client would take
WCSPR here because it is listed first, but that is luck, not logic — it
would have taken CX402 had the order differed, and then failed with an
insufficient-balance error at settlement rather than a clear "I cannot pay
this."

We pass a selector that matches on the asset hash we actually hold.

**Suggestion for the spec, worth raising with Israel and Meriç:** a client
cannot currently tell which of several same-network offers it is able to
pay without consulting its own balances per token. Either the selector
needs a documented "assets I hold" input, or clients should be expected to
filter by asset themselves — but right now the default path silently
depends on quote ordering.

## Comparison

| Buyer → CasCet gateway | Wall time |
|---|---|
| Sluice's buyer, 20 Nov | 14.2 s |
| Pico's buyer, 23 Nov | 11.8 s |

Same tool, same WCSPR amount, different client stacks. These are single
calls, not distributions — the gap is not meaningful on n=1 each.

## Triangle status

| | → Sluice | → Pico | → CasCet |
|---|---|---|---|
| **Sluice** | — | 3 | 1 (20 Nov) |
| **Pico** | 8 exact + 11 buyer-settle | — | **1 (23 Nov, this run)** |
| **CasCet** | 5 (21 Nov) | 11 | — |

All six edges now settled, across three independently built x402
implementations, with no glue code written for any of them.
