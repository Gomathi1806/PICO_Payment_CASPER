#!/usr/bin/env node
// ─── Pico → Sluice cross-test buyer ─────────────────────────────
// Points Pico's Casper agent key at Israel's Sluice streaming meter
// (Casper Forward cohort 1 cross-test, agreed 9 Nov 2026).
//
// Pico charges PER REQUEST; Sluice charges PER SECOND. Same agent key,
// same ExactCasperScheme, same CEP-18 x402 rails — so this is a real
// outside agent on their meter, and a check that our key works against
// an x402 resource server we did not write.
//
// Instruments every tick so we can report back something useful:
// wall-clock settlement latency per tick, failures, and tx hashes.
//
//   node agent/sluice-buyer.mjs                 # default run (server pays gas, "exact")
//   node agent/sluice-buyer.mjs --ticks 5       # manual-loop tick count
//   node agent/sluice-buyer.mjs --mock          # no payment, no key
//   node agent/sluice-buyer.mjs --buyer-settle  # WE submit each transfer and pay our own gas
//   node agent/sluice-buyer.mjs --gas-budget 40 # cap self-paid gas for the run, in CSPR
//
// buyer-settle (sluice-x402 >= 0.3.0) flips who submits the signed transfer. Under "exact"
// the server's facilitator submits and eats the gas; under "buyer-settle" this agent submits
// from its own account at ~3.3 CSPR a tick. That is the mainnet-shaped path, because mainnet
// Sluice servers do not pay gas for buyers.
//
// Env:
//   SLUICE_SERVER_URL      default: hosted server
//   CASPER_AGENT_KEY_PATH  default: agent/keys/agent-secret.pem
//   SLUICE_NETWORK         default: casper:casper-test

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Sluice, HOSTED_SERVER } from 'sluice-x402';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const a = { ticks: 6, mock: false, buyerSettle: false, gasBudget: 60 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ticks') a.ticks = Number(argv[++i]);
    else if (argv[i] === '--mock') a.mock = true;
    else if (argv[i] === '--buyer-settle' || argv[i] === '--pay-gas') a.buyerSettle = true;
    else if (argv[i] === '--gas-budget') a.gasBudget = Number(argv[++i]);
  }
  return a;
}
const args = parseArgs(process.argv.slice(2));

const SERVER_URL = process.env.SLUICE_SERVER_URL || HOSTED_SERVER;
const KEY_PATH =
  process.env.CASPER_AGENT_KEY_PATH || path.join(__dirname, 'keys', 'agent-secret.pem');
const NETWORK = process.env.SLUICE_NETWORK || 'casper:casper-test';
const MODE = args.mock ? 'mock' : 'live';

const X402 = 1_000_000_000n; // smallest units per 1 X402
const MOTES = 1_000_000_000n; // motes per 1 CSPR
const fmt = (motes) => `${(Number(motes) / Number(X402)).toFixed(6)} X402`;
const gasFmt = (motes) => `${(Number(motes ?? 0n) / Number(MOTES)).toFixed(4)} CSPR`;
const ms = (n) => `${n.toFixed(0)}ms`;
const SETTLE_MODE = args.buyerSettle ? 'buyer-settle' : 'exact';

const report = {
  ranAt: new Date().toISOString(),
  server: SERVER_URL,
  network: NETWORK,
  mode: MODE,
  settleMode: SETTLE_MODE,
  whoPaysGas: args.buyerSettle ? 'buyer (this agent)' : 'server facilitator',
  gasBudgetCSPR: args.buyerSettle ? args.gasBudget : null,
  gas: { perTickMotes: [], totalMotes: '0' },
  agent: null,
  catalogue: [],
  manualLoop: { stream: null, ticks: [], failures: [], closed: null },
  autonomousLoop: null,
  observations: [],
};

console.log('🤖 Pico buyer agent → Sluice streaming meter');
console.log(`   server  : ${SERVER_URL}`);
console.log(`   network : ${NETWORK}`);
console.log(`   mode    : ${MODE}`);
console.log(`   settle  : ${SETTLE_MODE}  (gas paid by ${args.buyerSettle ? 'us' : 'the server'})`);
if (args.buyerSettle) console.log(`   gas cap : ${args.gasBudget} CSPR for this run`);
console.log(`   key     : ${MODE === 'live' ? KEY_PATH : '(none — mock)'}\n`);

// ── connect ───────────────────────────────────────────────────
let t0 = performance.now();
const sluice = await Sluice.connect({
  serverUrl: SERVER_URL,
  ...(MODE === 'live'
    ? {
        mode: 'live',
        keyPath: KEY_PATH,
        keyAlgo: 'ed25519',
        network: NETWORK,
        // true  => always buyer-settle; refuses a server that will not let us submit.
        // unset => the server pays where it offers to. Explicit false keeps the old behaviour.
        ...(args.buyerSettle ? { payGas: true } : {}),
      }
    : {}),
});
const connectMs = performance.now() - t0;
report.agent = sluice.agentId;
console.log(`🔑 connected as ${sluice.agentId}  (${ms(connectMs)})\n`);

// ── catalogue ─────────────────────────────────────────────────
t0 = performance.now();
const streams = await sluice.listStreams();
const listMs = performance.now() - t0;
report.catalogue = streams.map((s) => ({
  id: s.id, rate: s.ratePerSecond, asset: s.asset, provider: s.provider,
}));
console.log(`📚 ${streams.length} streams (${ms(listMs)}):`);
for (const s of streams) {
  console.log(`   ${s.id.padEnd(14)} ${fmt(BigInt(s.ratePerSecond))}/s  ${s.provider ?? ''}`);
}
console.log();

// ── phase 1: manual loop, instrumented per tick ───────────────
const STREAM_ID = 'btc-usd';
console.log(`── phase 1: manual loop on ${STREAM_ID}, ${args.ticks} ticks ──\n`);
report.manualLoop.stream = STREAM_ID;

const session = await sluice.open(STREAM_ID, {
  policy: 'pico-crosstest',
  objective: 'Measure per-tick settlement latency from an outside agent',
});
console.log(`🚪 session ${session.id}\n`);

let lastPrice = null;
let gasTotal = 0n;
for (let i = 1; i <= args.ticks; i++) {
  const start = performance.now();
  try {
    const res = await sluice.payTick(session.id);
    const latency = performance.now() - start;
    const paid = BigInt(res.session.totalPaid);
    const price = res.data?.price ?? null;
    const drift = lastPrice != null && price != null
      ? ((price - lastPrice) / lastPrice) * 100 : null;
    lastPrice = price;

    report.manualLoop.ticks.push({
      tick: i,
      latencyMs: Math.round(latency),
      transactionHash: res.transactionHash ?? res.txHash,
      gasMotes: (res.gasMotes ?? 0n).toString(),
      explorerUrl: res.explorerUrl,
      network: res.network,
      cumulativePaid: res.session.totalPaid,
      settledMs: res.session.settledMs,
      dataKeys: res.data && typeof res.data === 'object' ? Object.keys(res.data) : null,
      price,
    });
    console.log(
      `  tick ${String(i).padStart(2)}  ${ms(latency).padStart(7)}  ` +
      `paid ${fmt(paid).padEnd(16)} ${price != null ? `price ${price}` : ''}` +
      `${drift != null ? ` (${drift >= 0 ? '+' : ''}${drift.toFixed(3)}%)` : ''}`
    );
    const gasThisTick = res.gasMotes ?? 0n;
    gasTotal += gasThisTick;
    report.gas.perTickMotes.push(gasThisTick.toString());
    console.log(`           tx ${res.transactionHash ?? res.txHash}`);
    if (args.buyerSettle) console.log(`           gas ${gasFmt(gasThisTick)} (we submitted it)`);
  } catch (err) {
    const latency = performance.now() - start;
    report.manualLoop.failures.push({
      tick: i, latencyMs: Math.round(latency), error: String(err?.message ?? err),
    });
    console.log(`  tick ${String(i).padStart(2)}  ❌ ${ms(latency)}  ${err?.message ?? err}`);
  }
  if (i < args.ticks) await new Promise((r) => setTimeout(r, 2000));
}

const closed = await sluice.close(session.id, 'cross-test complete, measurements taken');
report.manualLoop.closed = {
  status: closed.status, ticks: closed.ticks,
  totalPaid: closed.totalPaid, closedReason: closed.closedReason,
};
console.log(`\n🚪 closed — ${closed.ticks} ticks, ${fmt(BigInt(closed.totalPaid))} total\n`);

// ── phase 2: the advertised autonomous loop ───────────────────
console.log('── phase 2: stream() autonomous loop on casper-blocks ──\n');
let seenHeights = new Set();
try {
  const summary = await sluice.stream('casper-blocks', {
    budgetX402: 0.01,
    maxTicks: 4,
    tickMs: 2000,
    // Only meaningful under buyer-settle; the SDK stops before a tick whose gas would cross it.
    ...(args.buyerSettle ? { gasBudgetCSPR: Math.max(0, args.gasBudget - Number(gasTotal) / 1e9) } : {}),
    decide: (chunk, ctx) => {
      const h = chunk?.height ?? chunk?.blockHeight ?? null;
      if (h != null) seenHeights.add(h);
      if (seenHeights.size >= 2) {
        return { keepStreaming: false, reason: `saw ${seenHeights.size} distinct blocks, objective met` };
      }
      if (ctx.spentMotes + ctx.nextTickMotes > ctx.budgetMotes) {
        return { keepStreaming: false, reason: 'next tick would breach budget' };
      }
      return { keepStreaming: true, reason: `only ${seenHeights.size} block(s) so far` };
    },
    onTick: ({ tick, data, transactionHash, txHash, gasMotes }) => {
      const h = transactionHash ?? txHash;
      const g = args.buyerSettle ? `  gas ${gasFmt(gasMotes)}` : '';
      console.log(`  tick ${tick}  ${h.slice(0, 16)}…${g}  ${JSON.stringify(data).slice(0, 90)}`);
    },
  });
  report.autonomousLoop = {
    ticks: summary.ticks,
    totalPaidMotes: summary.totalPaidMotes.toString(),
    closeReason: summary.closeReason,
    transactionHashes: summary.transactionHashes ?? summary.txHashes,
    gasPaidMotes: (summary.gasPaidMotes ?? 0n).toString(),
    settlement: summary.settlement ?? null,
  };
  gasTotal += summary.gasPaidMotes ?? 0n;
  if (args.buyerSettle) console.log(`   gas this phase: ${gasFmt(summary.gasPaidMotes ?? 0n)}`);
  console.log(`\n🛑 gate closed: ${summary.closeReason}`);
  console.log(`   ${summary.ticks} ticks, ${fmt(summary.totalPaidMotes)}\n`);
} catch (err) {
  report.autonomousLoop = { error: String(err?.message ?? err) };
  console.log(`\n❌ stream() failed: ${err?.message ?? err}\n`);
}

// ── summary ───────────────────────────────────────────────────
const lat = report.manualLoop.ticks.map((t) => t.latencyMs).sort((a, b) => a - b);
if (lat.length) {
  const sum = lat.reduce((a, b) => a + b, 0);
  report.observations.push({
    metric: 'tick settlement latency (ms)',
    n: lat.length,
    min: lat[0],
    median: lat[Math.floor(lat.length / 2)],
    max: lat[lat.length - 1],
    mean: Math.round(sum / lat.length),
  });
}
report.observations.push({
  metric: 'tick failures',
  attempted: report.manualLoop.ticks.length + report.manualLoop.failures.length,
  failed: report.manualLoop.failures.length,
});
report.gas.totalMotes = gasTotal.toString();
if (args.buyerSettle) {
  const perTick = report.gas.perTickMotes.map(Number).filter((n) => n > 0).sort((a, b) => a - b);
  report.observations.push({
    metric: 'self-paid gas (CSPR)',
    settleMode: SETTLE_MODE,
    ticksPaidByUs: perTick.length,
    perTickMin: perTick.length ? +(perTick[0] / 1e9).toFixed(4) : null,
    perTickMedian: perTick.length ? +(perTick[Math.floor(perTick.length / 2)] / 1e9).toFixed(4) : null,
    perTickMax: perTick.length ? +(perTick[perTick.length - 1] / 1e9).toFixed(4) : null,
    totalCSPR: +(Number(gasTotal) / 1e9).toFixed(4),
  });
}

const reportName = args.buyerSettle
  ? 'sluice-buyersettle-report.json'
  : 'sluice-crosstest-report.json';
const out = path.join(__dirname, '..', 'docs', reportName);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(report, null, 2));

console.log('── summary ──');
for (const o of report.observations) console.log('  ', JSON.stringify(o));
console.log(`\n📄 report written: ${out}`);
