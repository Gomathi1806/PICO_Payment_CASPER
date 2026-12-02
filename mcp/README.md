# pico-casper-mcp

Let an AI agent buy things. One command, no account, no card, no human.

This is an [MCP](https://modelcontextprotocol.io) server that gives any
MCP-capable agent a Casper wallet and four tools: find paid content and API
endpoints, ask what one costs, pay for it in native CSPR, and get the answer
back. Payment follows the HTTP 402 challenge-response flow, so the agent
discovers the price at the moment it needs the thing — nobody signs a contract
or provisions an API key first.

```bash
claude mcp add pico -- npx -y pico-casper-mcp
```

Then, before it can spend, give it a wallet:

```bash
npx -y pico-casper-mcp keygen
```

That prints a public key and a faucet link. Testnet CSPR is free.

## What the agent gets

| Tool | What it does |
|---|---|
| `wallet_status` | Its own account, live on-chain balance, spend cap |
| `discover_content` | The catalog: ids, titles, prices, and which parameters an API takes |
| `get_quote` | HTTP 402 payment requirements for one item |
| `pay_and_unlock` | Signs and broadcasts the CSPR transfer, verifies it on chain, returns the content or the API result |

A paid API call is the interesting one. `discover_content` tells the agent an
endpoint takes, say, `deployHash`; `pay_and_unlock` passes it through with the
payment, and the agent gets back an answer that did not exist until it paid for
it. Not a file behind a paywall — a question answered on demand.

## The spend cap

`pay_and_unlock` refuses anything above `MCP_MAX_SPEND_CSPR` (default 25) and
refuses it **before signing**. The model reasons freely about what to buy; the
wallet obeys the cap regardless of what the model concludes. Set it lower for
an agent you are still learning to trust:

```bash
MCP_MAX_SPEND_CSPR=1 npx -y pico-casper-mcp
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PICO_BASE_URL` | `https://casper.picomicropay.nl` | Store to buy from |
| `CASPER_AGENT_KEY_PATH` | `~/.pico-casper/agent-secret.pem` | Where the agent's key lives |
| `MCP_MAX_SPEND_CSPR` | `25` | Per-item ceiling, enforced pre-signing |

For a client that takes JSON rather than a CLI:

```json
{
  "mcpServers": {
    "pico": {
      "command": "npx",
      "args": ["-y", "pico-casper-mcp"],
      "env": { "MCP_MAX_SPEND_CSPR": "5" }
    }
  }
}
```

## The key

Ed25519, written to `~/.pico-casper/agent-secret.pem` at `chmod 600`, and it
never leaves the machine — this server signs locally and broadcasts the signed
deploy, so no remote service ever sees it. Use a throwaway testnet key funded
from the faucet. Don't point this at a key holding anything you'd miss.

## Selling, rather than buying

The other half of Pico is for whoever owns the endpoint. You hand over a URL
and a price; Pico serves the 402 quote, verifies payment on chain, forwards the
call, and 95% of every payment reaches you — enforced by the contract, not by
trust. Your upstream credential stays yours: Pico stores the *name* of a server
environment variable, never the secret.

Currently on Casper testnet. [casper.picomicropay.nl](https://casper.picomicropay.nl)

## Links

- Demo, with a real agent paying on chain: <https://casper.picomicropay.nl/demo>
- Source: <https://github.com/Gomathi1806/PICO_Payment_CASPER>
- Built in [Casper Forward](https://forward.casper.network)

MIT.
