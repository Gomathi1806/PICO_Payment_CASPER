import { DeployUtil, CLPublicKey, Keys } from 'casper-js-sdk';
import { submitDeploy } from './server';
import { getCasperConfig, motesToCspr, deployExplorerUrl } from './config';

/**
 * The public agent demo.
 *
 * Runs the whole x402 loop server-side — ask the price, pay from the
 * demo wallet, retry with the proof, return the answer — and yields each
 * beat so a browser can watch it happen. This exists so the agent rail
 * can be *shown*, not just described: a browser address bar cannot send
 * the payment header, so without this there is nothing to look at.
 *
 * The key lives in DEMO_AGENT_KEY_PEM, a server environment variable,
 * and should be a throwaway testnet key funded from the faucet — never
 * the one on anybody's laptop, and never a key with mainnet value.
 * Anyone who loads the page can spend it, which is why the caller
 * rate-limits and why the per-run cap below is enforced before signing.
 */

/** Hard ceiling per run, whatever a link claims to cost. */
export const DEMO_MAX_SPEND_CSPR = Number(process.env.DEMO_MAX_SPEND_CSPR) || 10;

const TRANSFER_GAS_MOTES = 100_000_000n; // 0.1 CSPR, flat on Casper

export type DemoStep =
  | { step: 'wallet'; account: string; balanceCspr: string; explorer: string }
  | { step: 'quote'; priceUsd: string; amountCspr: string; payTo: string; params: string[] }
  | { step: 'policy'; capCspr: number; allowed: boolean; note: string }
  | { step: 'paying' }
  | { step: 'paid'; deployHash: string; explorerUrl: string; replay?: boolean }
  | { step: 'settling'; attempt: number }
  | { step: 'answer'; result: unknown; replay?: boolean }
  | { step: 'error'; message: string };

function loadDemoKeys() {
  const raw = process.env.DEMO_AGENT_KEY_PEM;
  if (!raw) {
    throw new Error(
      'The demo wallet is not configured yet — DEMO_AGENT_KEY_PEM is missing on the server.',
    );
  }
  // Environment variables flatten newlines in a lot of places, so accept
  // a PEM pasted either with real line breaks or with literal \n.
  const pem = raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
  const priv = Keys.Ed25519.parsePrivateKey(Keys.Ed25519.readBase64WithPEM(pem));
  const pub = Keys.Ed25519.privateToPublicKey(priv);
  return Keys.Ed25519.parseKeyPair(pub, priv);
}

async function getBalanceMotes(publicKeyHex: string): Promise<bigint> {
  const config = getCasperConfig();
  const res = await fetch(config.rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'query_balance',
      params: { purse_identifier: { main_purse_under_public_key: publicKeyHex } },
    }),
  });
  const body = await res.json();
  return BigInt(body?.result?.balance ?? '0');
}

/**
 * Walk the loop, yielding each step. Any failure is yielded as an
 * `error` step rather than thrown, so the page always shows where it
 * stopped instead of going blank.
 */
export async function* runDemoAgent(
  baseUrl: string,
  linkId: string,
  params: Record<string, string>,
  /**
   * When set, show the loop without paying again, reusing this earlier
   * settled payment. Used when the wallet is resting: a visitor still
   * sees a true, complete run rather than a dead end, clearly marked as
   * a replay. Everything but the signing step is live.
   */
  replayDeployHash?: string,
) {
  let keys: ReturnType<typeof loadDemoKeys>;
  try {
    keys = loadDemoKeys();
  } catch (e) {
    yield { step: 'error', message: (e as Error).message } as DemoStep;
    return;
  }

  const account = keys.publicKey.toHex();
  const config = getCasperConfig();

  const qs = new URLSearchParams(params).toString();
  const endpoint = `/api/casper/content/${linkId}${qs ? `?${qs}` : ''}`;
  const url = new URL(endpoint, baseUrl).toString();

  try {
    // ── 1. the wallet ────────────────────────────────────────────
    const balance = await getBalanceMotes(account);
    yield {
      step: 'wallet',
      account,
      balanceCspr: motesToCspr(balance),
      explorer: `${config.explorerUrl}/account/${account}`,
    } as DemoStep;

    // ── 2. ask what it costs ─────────────────────────────────────
    const quoteRes = await fetch(url);
    const quoteBody = await quoteRes.json();
    if (quoteRes.status !== 402 || !quoteBody?.accepts?.[0]) {
      yield { step: 'error', message: `Expected a 402 quote, got ${quoteRes.status}.` } as DemoStep;
      return;
    }
    const a = quoteBody.accepts[0];
    yield {
      step: 'quote',
      priceUsd: String(a.priceUsd),
      amountCspr: String(a.amountCspr),
      payTo: String(a.payTo),
      params: quoteBody.resource?.params ?? [],
    } as DemoStep;

    // ── 3. spending policy, BEFORE anything is signed ────────────
    const amountMotes = BigInt(a.amountMotes);
    const capMotes = BigInt(Math.floor(DEMO_MAX_SPEND_CSPR * 1e9));
    const withinCap = amountMotes <= capMotes;
    yield {
      step: 'policy',
      capCspr: DEMO_MAX_SPEND_CSPR,
      allowed: withinCap,
      note: withinCap
        ? `${a.amountCspr} CSPR is inside the ${DEMO_MAX_SPEND_CSPR} CSPR cap.`
        : `${a.amountCspr} CSPR is over the ${DEMO_MAX_SPEND_CSPR} CSPR cap — refusing before signing.`,
    } as DemoStep;
    if (!withinCap) return;

    if (balance < amountMotes + TRANSFER_GAS_MOTES) {
      yield {
        step: 'error',
        message: `The demo wallet is out of funds (${motesToCspr(balance)} CSPR). Top it up at the testnet faucet.`,
      } as DemoStep;
      return;
    }

    // ── 4. pay (or reuse an earlier payment, when replaying) ─────
    if (replayDeployHash) {
      yield {
        step: 'paid',
        deployHash: replayDeployHash,
        explorerUrl: deployExplorerUrl(replayDeployHash),
        replay: true,
      } as DemoStep;
      const res = await fetch(url, { headers: { 'X-Casper-Deploy-Hash': replayDeployHash } });
      const body = await res.json().catch(() => ({}));
      if (res.status === 200) {
        yield { step: 'answer', result: body.result ?? body, replay: true } as DemoStep;
      } else {
        yield { step: 'error', message: 'Could not replay the last run.' } as DemoStep;
      }
      return;
    }

    yield { step: 'paying' } as DemoStep;
    const deployParams = new DeployUtil.DeployParams(
      keys.publicKey,
      config.chainName,
      1,
      30 * 60 * 1000,
    );
    const session = DeployUtil.ExecutableDeployItem.newTransfer(
      a.amountMotes,
      CLPublicKey.fromHex(a.payTo),
      undefined,
      a.transferId,
    );
    const payment = DeployUtil.standardPayment(TRANSFER_GAS_MOTES.toString());
    const signed = DeployUtil.signDeploy(
      DeployUtil.makeDeploy(deployParams, session, payment),
      keys,
    );
    const deployHash = await submitDeploy(DeployUtil.deployToJson(signed));
    yield {
      step: 'paid',
      deployHash,
      explorerUrl: deployExplorerUrl(deployHash),
    } as DemoStep;

    // ── 5. retry with the proof until the chain catches up ───────
    const deadline = Date.now() + 180_000;
    let attempt = 0;
    while (Date.now() < deadline) {
      attempt += 1;
      yield { step: 'settling', attempt } as DemoStep;
      const res = await fetch(url, { headers: { 'X-Casper-Deploy-Hash': deployHash } });
      const body = await res.json().catch(() => ({}));
      if (res.status === 200) {
        yield { step: 'answer', result: body.result ?? body } as DemoStep;
        return;
      }
      if (res.status !== 202) {
        yield {
          step: 'error',
          message: body?.error ?? `Unlock failed with HTTP ${res.status}.`,
        } as DemoStep;
        return;
      }
      const after = Number(res.headers.get('retry-after'));
      await new Promise((r) => setTimeout(r, Number.isFinite(after) && after > 0 ? after * 1000 : 6000));
    }
    yield { step: 'error', message: 'Timed out waiting for settlement.' } as DemoStep;
  } catch (e) {
    console.error('[pico/demo-agent]', e);
    // Never surface raw internals — they can carry the RPC url or key paths.
    yield { step: 'error', message: 'The demo run failed. Please try again.' } as DemoStep;
  }
}
