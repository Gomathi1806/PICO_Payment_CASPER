import { NextRequest, NextResponse, after } from 'next/server';
import { db } from '@/db';
import { isUuid } from '@/lib/utils/uuid';
import { payments, users, widgetViews } from '@/db/schema';
import { eq } from 'drizzle-orm';
import {
  ACTIVE_CASPER_NETWORK,
  deployExplorerUrl,
  getCasperConfig,
  motesToCspr,
} from '@/lib/casper/config';
import {
  getDeployExecution,
  parseTransferDeploy,
  targetMatchesCreator,
} from '@/lib/casper/server';
import { getCsprUsdRate, minAcceptableMotes, usdToMotes } from '@/lib/casper/price';
import { fetchOrigin, isProxyLink, parseAllowedParams } from '@/lib/proxy/origin';

/**
 * Casper-native x402-style paywalled content endpoint — the CSPR twin
 * of /api/content/[id] (which speaks EVM x402 via the Coinbase
 * facilitator). Casper's native x402 support is new, so this route
 * implements the same HTTP 402 dance directly against the node:
 *
 *   GET /api/casper/content/[id]
 *     • No payment header → 402 with machine-readable payment
 *       requirements (payTo key, amount in motes, chain name)
 *     • X-Casper-Deploy-Hash header → the deploy is fetched FROM THE
 *       NODE, checked for successful execution, correct recipient and
 *       amount, then the content is returned and the payment recorded.
 *
 * This is the endpoint autonomous agents hit: an agent gets the 402,
 * pays with its own Casper account (native transfer with the quoted
 * transfer id), retries with the deploy hash, and gets the content —
 * no browser, no human, machine-to-machine commerce on Casper.
 */

/** How long a client should wait before retrying a settling payment. */
const RETRY_AFTER_SECONDS = 5;

async function loadLink(linkId: string) {
  if (!isUuid(linkId)) return null;

  const link = await db.query.picoLinks.findFirst({
    where: (picoLinks, { eq }) => eq(picoLinks.id, linkId),
  });
  if (!link) return null;

  const creator = await db.query.users.findFirst({
    where: eq(users.id, link.creatorId),
  });
  if (!creator?.casperPublicKey) return null;

  return { link, creatorCasperKey: creator.casperPublicKey };
}

/**
 * A paid request whose deploy is still confirming on-chain.
 *
 * Answering this with 402 tells a client it still has to pay, which is
 * how the same buyer ends up paying twice; a directory that bought from
 * 6,478 x402 endpoints found 464 asking to be paid again after payment.
 * `pending: true` is kept for older clients that look at the body.
 */
function pendingSettlement(message: string, deployHash: string) {
  return NextResponse.json(
    {
      status: 'pending',
      error: message,
      pending: true,
      deployHash,
      retryAfterSeconds: RETRY_AFTER_SECONDS,
    },
    {
      status: 202,
      headers: { 'Retry-After': String(RETRY_AFTER_SECONDS) },
    },
  );
}

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;

  const loaded = await loadLink(id);
  if (!loaded) {
    return NextResponse.json(
      { error: 'Link not found or creator has not enabled Casper payments.' },
      { status: 404 },
    );
  }
  const { link, creatorCasperKey } = loaded;

  // Count the paywall impression (mirrors the EVM route).
  const referrer = req.headers.get('referer');
  const userAgent = req.headers.get('user-agent');
  after(async () => {
    try {
      await db.insert(widgetViews).values({
        linkId: id,
        referrer: referrer?.slice(0, 500) ?? null,
        userAgent: userAgent?.slice(0, 500) ?? null,
      });
    } catch (e) {
      console.warn('[pico/casper] widget_views insert failed:', e);
    }
  });

  const deployHash = req.headers
    .get('x-casper-deploy-hash')
    ?.trim()
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '');

  // ── No payment yet → 402 with the requirements ──────────────
  if (!deployHash) {
    const rate = await getCsprUsdRate();
    const config = getCasperConfig();
    const amountMotes = usdToMotes(Number(link.price), rate);
    return NextResponse.json(
      {
        error: 'Payment required',
        x402Version: 2,
        accepts: [
          {
            scheme: 'casper-native-transfer',
            network: config.chainName,
            payTo: creatorCasperKey,
            asset: 'CSPR',
            amountMotes: amountMotes.toString(),
            amountCspr: motesToCspr(amountMotes),
            priceUsd: link.price,
            transferId: parseInt(id.replace(/-/g, '').slice(0, 12), 16),
            description: `Unlock: ${link.title}`,
            instructions:
              'Send a native CSPR transfer of amountMotes to payTo with the given transferId as the memo, then retry this request with the X-Casper-Deploy-Hash header set to your deploy hash.',
          },
        ],
        // For a paid-proxy endpoint the price buys one *computed* answer,
        // so the quote has to tell the agent which parameters to send —
        // without this it cannot construct a call it has already paid for.
        ...(isProxyLink(link)
          ? {
              resource: {
                kind: 'api',
                params: parseAllowedParams(link.allowedParams),
                note: 'Send these as query parameters on the paid retry. One payment buys one call.',
              },
            }
          : {}),
      },
      { status: 402 },
    );
  }

  if (deployHash.length !== 64) {
    return NextResponse.json({ error: 'Malformed X-Casper-Deploy-Hash.' }, { status: 400 });
  }

  // ── Payment presented → verify against the node ─────────────
  try {
    // Fast path: already verified and recorded (agent retry).
    const existing = await db.query.payments.findFirst({
      where: (payments, { and, eq }) => and(
        eq(payments.linkId, id),
        eq(payments.txHash, deployHash),
      ),
    });

    if (!existing) {
      const execution = await getDeployExecution(deployHash);
      // The payment has been made but the chain has not caught up yet.
      // This is NOT 402: the caller owes nothing, it just has to wait,
      // and a client that reads only the status code would pay twice.
      // 202 + Retry-After says "accepted, still settling" instead.
      if (!execution.found) {
        return pendingSettlement(
          'Deploy not found on the node yet. Retry shortly.',
          deployHash,
        );
      }
      if (!execution.executed) {
        return pendingSettlement(
          'Deploy not executed yet. Retry shortly.',
          deployHash,
        );
      }
      if (!execution.success) {
        return NextResponse.json(
          { error: `Deploy execution failed: ${execution.errorMessage ?? 'unknown'}` },
          { status: 402 },
        );
      }

      const { details } = parseTransferDeploy({
        deploy: (execution.deployJson as { deploy?: unknown })?.deploy ?? execution.deployJson,
      });
      if (details.deployHash !== deployHash) {
        return NextResponse.json({ error: 'Deploy hash mismatch.' }, { status: 402 });
      }
      if (!targetMatchesCreator(details.targetHex, creatorCasperKey)) {
        return NextResponse.json(
          { error: 'Transfer recipient is not this creator.' },
          { status: 402 },
        );
      }

      const rate = await getCsprUsdRate();
      if (details.amountMotes < minAcceptableMotes(Number(link.price), rate)) {
        return NextResponse.json(
          { error: 'Transfer amount below the required price.' },
          { status: 402 },
        );
      }

      await db.insert(payments).values({
        linkId: id,
        txHash: deployHash,
        payerAddress: details.senderPublicKeyHex,
        amount: link.price,
        chain: ACTIVE_CASPER_NETWORK,
      });
    }

    // Payment is verified. A proxy endpoint now calls the seller's own
    // API with the caller's (allowlisted) parameters and returns that
    // response; everything else resolves to its stored content as before.
    if (isProxyLink(link)) {
      const origin = await fetchOrigin(link, req.nextUrl.searchParams);
      if (!origin.ok) {
        // The caller has paid and we could not deliver. Say so plainly,
        // with the settled deploy, so the failure is auditable — and
        // never leak the upstream URL, status detail or credential.
        return NextResponse.json(
          {
            error: origin.error,
            paid: true,
            explorerUrl: deployExplorerUrl(deployHash),
          },
          { status: origin.status },
        );
      }
      return NextResponse.json({
        title: link.title,
        type: 'API',
        result: origin.body,
        explorerUrl: deployExplorerUrl(deployHash),
      });
    }

    return NextResponse.json({
      contentUrl: link.contentUrl,
      title: link.title,
      type: link.type,
      explorerUrl: deployExplorerUrl(deployHash),
    });
  } catch (error) {
    console.error('[pico/casper] agent verification failed:', error);
    const message = error instanceof Error ? error.message : 'Unknown error';
    return NextResponse.json({ error: `Verification failed: ${message}` }, { status: 500 });
  }
}
