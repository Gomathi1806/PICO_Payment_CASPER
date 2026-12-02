#!/usr/bin/env node
// ─── Pico buyer → CasCet's x402 gateway ─────────────────────
// The third edge of the cohort triangle: Pico's agent paying
// CasCet's (Meriç's) paid tool over standard x402, in WCSPR.
//
// Deliberately the SAME client stack as agent/x402-buyer.mjs —
// @x402/fetch + @make-software/casper-x402's ExactCasperScheme —
// with no CasCet-specific code beyond the URL and the asset
// preference. If this works unmodified, that is the point.
//
//   node agent/cascet-buyer.mjs
//
// Env:
//   CASPER_AGENT_KEY_PATH  PEM (must hold WCSPR; wrap with agent/wrap-cspr.js)
//   CASCET_URL             override the gateway endpoint

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { x402Client, x402HTTPClient, wrapFetchWithPayment } from '@x402/fetch';
import { createClientCasperSigner } from '@make-software/casper-x402';
import { ExactCasperScheme } from '@make-software/casper-x402/exact/client';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const URL_ = process.env.CASCET_URL
  || 'https://cascet.mericcintosun.com/tools/get_cspr_market_data';
const KEY_PATH = process.env.CASPER_AGENT_KEY_PATH
  || path.join(__dirname, 'keys', 'agent-secret.pem');

// WCSPR on Casper testnet — the asset we hold. CasCet also quotes its
// own CX402 token, which we do not hold, so pick WCSPR explicitly.
const WCSPR = '3d80df21ba4ee4d66a2a1f60c32570dd5685e4b279f6538162a5fd1314847c1e';

console.log('🤖 Pico buyer → CasCet gateway (standard x402, WCSPR)');
console.log(`   url : ${URL_}`);
console.log(`   key : ${KEY_PATH}\n`);

const signer = await createClientCasperSigner(KEY_PATH);

const pickWcspr = (_v, options) => {
  console.log('📋 Gateway quoted:');
  for (const o of options) {
    const x = o.extra ?? {};
    const amt = Number(o.amount) / 1e9;
    console.log(`   ${String(x.symbol ?? '?').padEnd(6)} ${amt} on ${o.network}  (${String(o.asset).slice(0, 10)}…, ${x.authorizationStyle ?? '?'})`);
  }
  const hit = options.find((o) => String(o.asset).toLowerCase() === WCSPR);
  if (!hit) throw new Error('gateway did not offer WCSPR');
  console.log(`   → paying ${Number(hit.amount) / 1e9} WCSPR\n`);
  return hit;
};

const client = new x402Client(pickWcspr)
  .register('casper:*', new ExactCasperScheme(signer));
const fetchWithPayment = wrapFetchWithPayment(fetch, client);

const t0 = Date.now();
const response = await fetchWithPayment(URL_, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({}),
});
const ms = Date.now() - t0;

const text = await response.text();
console.log(`🌐 HTTP ${response.status} in ${(ms / 1000).toFixed(1)}s`);
if (!response.ok) {
  console.error('❌', text.slice(0, 600));
  process.exit(1);
}
let body;
try { body = JSON.parse(text); } catch { body = text; }
console.log('✅ Paid tool returned:');
console.log(typeof body === 'string' ? body.slice(0, 800) : JSON.stringify(body, null, 2).slice(0, 1200));

const settle = new x402HTTPClient(client).getPaymentSettleResponse((n) => response.headers.get(n));
let txHash = null;
if (settle) {
  console.log('\n💰 Settlement:', JSON.stringify(settle, null, 2));
  txHash = settle.transaction ?? null;
  if (txHash) console.log(`🔗 https://testnet.cspr.live/transaction/${txHash}`);
}

fs.writeFileSync(
  path.join(__dirname, '..', 'docs', 'cascet-crosstest-report.json'),
  JSON.stringify({
    ranAt: new Date().toISOString(),
    direction: 'Pico buyer → CasCet gateway',
    url: URL_,
    clientStack: '@x402/fetch 2.16.0 + @make-software/casper-x402 1.0.0 (unmodified)',
    scheme: 'exact', asset: 'WCSPR', network: 'casper:casper-test',
    httpStatus: response.status, elapsedMs: ms,
    transactionHash: txHash,
    explorerUrl: txHash ? `https://testnet.cspr.live/transaction/${txHash}` : null,
    settle: settle ?? null,
    response: body,
  }, null, 2) + '\n',
);
console.log('\n📄 report: docs/cascet-crosstest-report.json');
