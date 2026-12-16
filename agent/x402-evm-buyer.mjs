#!/usr/bin/env node
// ─── Pico standard-x402 buyer (EVM / Base Sepolia USDC) ──────────────
//
// Pays a Pico link over the STANDARD x402 protocol on an EVM network,
// so the payment is verified and settled by whichever facilitator the
// resource server is configured with. When that is Coinbase's CDP
// facilitator, this is also what puts the resource into the x402 Bazaar:
// the Bazaar has no registration endpoint (its client is GET-only), so a
// resource is indexed from real verify/settle traffic and from nothing
// else. One successful payment is the listing.
//
//   node agent/x402-evm-buyer.mjs --link <id>
//   node agent/x402-evm-buyer.mjs                 # first catalogue item
//   node agent/x402-evm-buyer.mjs --dry-run       # show the 402, pay nothing
//
// Env:
//   EVM_AGENT_PRIVATE_KEY  0x-prefixed key holding Base Sepolia USDC.
//                          Testnet only — see the network guard below.
//   PICO_BASE_URL          default https://casper.picomicropay.nl
//   ALLOW_MAINNET=1        required to spend on a mainnet chain id.
//
// Get testnet USDC free: https://faucet.circle.com (pick Base Sepolia).

import { x402Client } from '@x402/core/client';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { privateKeyToAccount } from 'viem/accounts';

const BASE_URL = (process.env.PICO_BASE_URL || 'https://casper.picomicropay.nl').replace(/\/+$/, '');
const KEY = process.env.EVM_AGENT_PRIVATE_KEY;
const DRY = process.argv.includes('--dry-run');

// Testnet chain ids we are willing to spend on without an explicit opt-in.
const TESTNET_CHAIN_IDS = new Set(['84532', '11155111', '421614', '11155420']);

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i === -1 ? undefined : process.argv[i + 1];
}

if (!KEY && !DRY) {
  console.error('EVM_AGENT_PRIVATE_KEY is not set.');
  console.error('Export a Base Sepolia key that holds test USDC, then re-run.');
  console.error('Or pass --dry-run to inspect the 402 without paying.');
  process.exit(1);
}

let linkId = arg('--link');
if (!linkId) {
  const cat = await fetch(`${BASE_URL}/api/casper/discover`).then((r) => r.json());
  const items = cat.items ?? cat.links ?? [];
  if (!items.length) {
    console.error('Catalogue is empty.');
    process.exit(1);
  }
  linkId = items[0].id;
  console.log(`No --link given; using first catalogue item: ${items[0].title ?? linkId}`);
}

const resource = `${BASE_URL}/api/content/${linkId}`;
console.log(`\nresource : ${resource}`);

// ── Inspect the 402 BEFORE paying anything ──────────────────────────
const probe = await fetch(resource);
if (probe.status !== 402) {
  console.error(`Expected 402, got ${probe.status}. Body: ${(await probe.text()).slice(0, 300)}`);
  process.exit(1);
}

const header = probe.headers.get('payment-required');
const offer = header
  ? JSON.parse(Buffer.from(header, 'base64').toString('utf8'))
  : await probe.clone().json();

console.log('\npayment options offered:');
for (const a of offer.accepts ?? []) {
  console.log(`  ${a.network}  ${a.amount} of ${a.asset}  ->  ${a.payTo}`);
}

// ── Network guard ───────────────────────────────────────────────────
// The project's CDP credentials are mainnet credentials. A resource
// server misconfigured to quote eip155:8453 would move REAL money here.
// Refuse unless the operator has said so explicitly.
const chainIds = (offer.accepts ?? [])
  .map((a) => String(a.network ?? '').split(':')[1])
  .filter(Boolean);
const mainnet = chainIds.filter((c) => !TESTNET_CHAIN_IDS.has(c));

if (mainnet.length && process.env.ALLOW_MAINNET !== '1') {
  console.error(`\nREFUSING TO PAY. This 402 quotes a mainnet chain id: ${mainnet.join(', ')}`);
  console.error('That would spend real funds. Re-run with ALLOW_MAINNET=1 only if you mean it.');
  process.exit(2);
}

if (DRY) {
  console.log('\n--dry-run: nothing was paid.');
  process.exit(0);
}

// ── Pay ─────────────────────────────────────────────────────────────
const account = privateKeyToAccount(KEY);
console.log(`\npayer    : ${account.address}`);

const client = new x402Client();
registerExactEvmScheme(client, { signer: account });

const paidFetch = wrapFetchWithPayment(globalThis.fetch, client);

const res = await paidFetch(resource);
console.log(`status   : ${res.status}`);

const settlement = res.headers.get('payment-response') ?? res.headers.get('x-payment-response');
if (settlement) {
  try {
    console.log('settlement:', JSON.parse(Buffer.from(settlement, 'base64').toString('utf8')));
  } catch {
    console.log('settlement header:', settlement);
  }
}

console.log('\nunlocked :', await res.text());
console.log(
  '\nIf the resource server used the CDP facilitator, this resource should\n' +
  'appear in the Bazaar within ~15 minutes. Check with:\n' +
  `  curl -s 'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources?limit=100' | grep -i pico`,
);
