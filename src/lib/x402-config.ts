import { createFacilitatorConfig } from '@coinbase/x402';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { decodePaymentResponseHeader } from '@x402/core/http';
import type { SettleResponse } from '@x402/core/types';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { ExactCasperScheme } from '@make-software/casper-x402/exact/server';
import { withX402 } from '@x402/next';
import { NextRequest, NextResponse, after } from 'next/server';
import { ACTIVE_CASPER_NETWORK } from '@/lib/casper/config';
import { getCsprUsdQuote } from '@/lib/casper/price';

/**
 * x402 facilitator setup.
 *
 * Ported from the Farcaster Pico project's lib/x402-config.ts and
 * adapted for pico-payment's use case: the payTo address is dynamic
 * per request (the creator's wallet for the given Pico link), not a
 * single fixed operator address.
 *
 * Phase 1 limitation: x402 sends payment to ONE address per request.
 * To preserve Pico's 5% revenue share, we'd need a router/splitter
 * contract. For now, x402 routes pay 100% to the creator. The direct
 * /p/[id] page keeps using EIP-5792 atomic batched calls which DO
 * collect the 5% fee — that's the hybrid model. Phase 2 will deploy
 * a PicoRouter contract and switch payTo to that.
 */

const NETWORK_ALIAS: Record<string, 'eip155:8453' | 'eip155:84532'> = {
  base: 'eip155:8453',
  'eip155:8453': 'eip155:8453',
  'base-sepolia': 'eip155:84532',
  'eip155:84532': 'eip155:84532',
};

export const DEFAULT_NETWORK = (NETWORK_ALIAS[
  (process.env.X402_NETWORK?.trim() || 'base-sepolia').toLowerCase()
] ?? 'eip155:84532') as string;

/**
 * CAIP-2 network id → the short label the `payments.chain` column uses
 * ('base' | 'base-sepolia' | 'casper' | 'casper-test'). The facilitator
 * answers in CAIP-2; the dashboard groups earnings by this label, so a
 * WCSPR settlement has to come back as 'casper-test', not 'base'.
 * Unknown networks are stored verbatim rather than guessed at.
 */
export function settlementChainLabel(network: string): string {
  switch (network) {
    case 'eip155:8453':
      return 'base';
    case 'eip155:84532':
      return 'base-sepolia';
    case 'casper:casper':
      return 'casper';
    case 'casper:casper-test':
      return 'casper-test';
    default:
      return network;
  }
}

// ─── Casper x402 (standard scheme via CSPR.cloud facilitator) ──
// The official Casper x402 facilitator settles CEP-18 payments
// (WCSPR) authorized by EIP-712 signatures — the payer signs off-chain
// and never spends gas. Requires a CSPR.cloud access token.
// https://docs.cspr.cloud/x402-facilitator-api/reference

export const CASPER_CAIP2 =
  ACTIVE_CASPER_NETWORK === 'casper' ? 'casper:casper' : 'casper:casper-test';

// Wrapped CSPR (CEP-18) package hashes. Testnet hash verified on-chain
// (query_global_state → name "Wrapped CSPR", symbol WCSPR, 9 decimals).
const WCSPR_PACKAGE_HASH: Record<string, string | null> = {
  'casper:casper-test':
    process.env.CASPER_WCSPR_PACKAGE_HASH_TESTNET ||
    '3d80df21ba4ee4d66a2a1f60c32570dd5685e4b279f6538162a5fd1314847c1e',
  'casper:casper': process.env.CASPER_WCSPR_PACKAGE_HASH_MAINNET || null,
};

const CSPR_CLOUD_FACILITATOR_URL =
  process.env.CSPR_CLOUD_FACILITATOR_URL || 'https://x402-facilitator.cspr.cloud';

export const casperX402Enabled = (): boolean =>
  !!process.env.CSPR_CLOUD_ACCESS_TOKEN && !!WCSPR_PACKAGE_HASH[CASPER_CAIP2];

function makeCasperFacilitatorClient(): HTTPFacilitatorClient {
  const auth = { Authorization: process.env.CSPR_CLOUD_ACCESS_TOKEN! };
  return new HTTPFacilitatorClient({
    url: CSPR_CLOUD_FACILITATOR_URL,
    createAuthHeaders: async () => ({
      verify: auth,
      settle: auth,
      supported: auth,
      bazaar: auth,
    }),
  });
}

/**
 * CDP credentials, read under every spelling we have actually seen.
 *
 * The canonical names are CDP_API_KEY_ID / CDP_API_KEY_SECRET, but this
 * project's Vercel environment has carried CDP_API_key / CDP_API_Secret
 * since 6 Jul 2026. Env var names are case-sensitive in Node on Linux,
 * so the canonical reads came back undefined and the CDP facilitator was
 * silently never used — for 163 days, with valid keys sitting right
 * there. Accepting the aliases is cheaper and less breakable than
 * renaming a secret that something else may read.
 *
 * Only variable NAMES are ever logged here, never values.
 */
const CDP_KEY_ID_ALIASES = [
  'CDP_API_KEY_ID',
  'CDP_API_key',
  'CDP_API_KEY',
  'CDP_KEY_ID',
] as const;

const CDP_KEY_SECRET_ALIASES = [
  'CDP_API_KEY_SECRET',
  'CDP_API_Secret',
  'CDP_API_SECRET',
  'CDP_KEY_SECRET',
] as const;

function firstSetEnv(names: readonly string[]): { name: string; value: string } | null {
  for (const name of names) {
    const value = process.env[name];
    if (value && value.trim()) return { name, value: value.trim() };
  }
  return null;
}

/**
 * Resolve the credentials under whichever alias they are set and write
 * them back under the canonical names.
 *
 * Env loaders sometimes escape the PEM's newlines as the literal two
 * characters \\n, which breaks key parsing. This has to run BEFORE
 * `facilitatorClients` is built, because `createFacilitatorConfig`
 * captures the secret at construction time — fixing it up later (as
 * ensureX402Ready used to) was too late to have any effect.
 */
function normalizeCdpEnv() {
  const id = firstSetEnv(CDP_KEY_ID_ALIASES);
  const secret = firstSetEnv(CDP_KEY_SECRET_ALIASES);

  if (id) process.env.CDP_API_KEY_ID = id.value;
  if (secret) process.env.CDP_API_KEY_SECRET = secret.value.replace(/\\n/g, '\n');

  if (id && secret) {
    console.log(
      `[pico/x402] CDP credentials found (id via ${id.name}, secret via ${secret.name})`,
    );
  } else {
    console.warn(
      '[pico/x402] CDP credentials NOT found. Tried ' +
        `${CDP_KEY_ID_ALIASES.join(', ')} for the id and ` +
        `${CDP_KEY_SECRET_ALIASES.join(', ')} for the secret. ` +
        'Base mainnet and Bazaar indexing both need them.',
    );
  }
}
normalizeCdpEnv();

export const cdpConfigured = (): boolean =>
  !!process.env.CDP_API_KEY_ID && !!process.env.CDP_API_KEY_SECRET;

// Facilitators, in precedence order. CDP's only answers to credentials:
// built without them every getSupported() came back 401 Unauthorized,
// which bought nothing and buried real errors in the log. The public
// x402.org facilitator covers Base Sepolia; Base mainnet needs the CDP
// keys. CSPR.cloud is added for the Casper scheme when a token is set.
const facilitatorClients = [
  ...(cdpConfigured()
    ? [
        new HTTPFacilitatorClient(
          createFacilitatorConfig(
            process.env.CDP_API_KEY_ID,
            process.env.CDP_API_KEY_SECRET,
          ),
        ),
      ]
    : []),
  new HTTPFacilitatorClient({ url: 'https://www.x402.org/facilitator' }),
  ...(casperX402Enabled() ? [makeCasperFacilitatorClient()] : []),
];

export const x402Server = new x402ResourceServer(facilitatorClients);

/**
 * Does a scheme server satisfy the INSTALLED @x402/core's contract?
 *
 * core >= 2.16 expects every registered scheme to expose a `paymentFlows`
 * map and a `defaultAssetTransferMethod` naming one of its keys.
 * `x402HTTPResourceServer.validateRouteConfiguration()` dereferences them
 * in the constructor, as `schemeServer.paymentFlows[atm]`, with no guard.
 *
 * @make-software/casper-x402@1.0.0 predates that contract — its peer
 * dependency pins @x402/core to exactly 2.15.0 — and defines neither
 * field. With core 2.33.0 resolved here (every @x402/* range in
 * package.json is ^2.16.0, and @x402/svm's ^2.33.0 pulled the family
 * forward) that lookup evaluated as `undefined[undefined]`, so EVERY
 * request whose accepts[] carried a Casper entry died inside
 * `withX402(...)` with "Cannot read properties of undefined (reading
 * 'undefined')" — which is how /api/content/[id] came to return 500 for
 * every link in production, Casper-only creators included.
 *
 * Checking first means an incompatible plugin costs us that one rail
 * instead of the whole endpoint.
 */
function satisfiesCoreSchemeContract(scheme: unknown): boolean {
  const s = scheme as {
    paymentFlows?: Record<string, unknown>;
    defaultAssetTransferMethod?: string;
  };
  return (
    !!s.paymentFlows &&
    typeof s.defaultAssetTransferMethod === 'string' &&
    !!s.paymentFlows[s.defaultAssetTransferMethod]
  );
}

let initialized = false;
export async function ensureX402Ready() {
  if (initialized) return;

  for (const net of ['eip155:8453', 'eip155:84532']) {
    try {
      x402Server.register(net as 'eip155:8453' | 'eip155:84532', new ExactEvmScheme());
    } catch (error) {
      console.error(`[pico/x402] Failed to register ${net}:`, error);
    }
  }

  // Casper standard x402: WCSPR (CEP-18) settled by the CSPR.cloud
  // facilitator. Prices stay in USD — the money parser converts to
  // WCSPR at the live CSPR spot rate (WCSPR is 1:1 wrapped CSPR).
  if (casperX402Enabled()) {
    try {
      const wcspr = WCSPR_PACKAGE_HASH[CASPER_CAIP2]!;
      const casperScheme = new ExactCasperScheme()
        .registerAsset(CASPER_CAIP2, wcspr, 9)
        .registerMoneyParser(async (usd, network) => {
          if (network !== CASPER_CAIP2) return null;
          const { rate } = await getCsprUsdQuote();
          const wcsprAmount = Number(usd) / rate;
          return {
            asset: wcspr,
            amount: wcsprAmount.toFixed(9),
            // `name` and `version` feed the EIP-712 domain — buildDomain()
            // reads them positionally — so they must not change.
            //
            // NOTHING IN HERE MAY VARY BETWEEN THE QUOTE AND THE PAID
            // RETRY. @x402/core matches the client's signed `accepted`
            // against freshly-built requirements, `extra` included, so a
            // field that moves on its own makes the retry fail with
            // "No matching payment requirements" and nothing settles.
            //
            // rateAgeSec and rateSource used to live here. rateAgeSec
            // ticks every second and rateSource flips to 'cached', so
            // any retry landing in a later second was rejected — CasCet
            // lost 5 of 8 paid retries to it. They are now returned as
            // response headers on the 402 instead (see withDynamicX402).
            //
            // priceUsd and rateUsd stay: they are fixed for the life of
            // a quote, and when the cached rate does move the `amount`
            // moves with it, which is a genuine re-quote.
            extra: {
              name: 'Wrapped CSPR',
              symbol: 'WCSPR',
              version: '1',
              decimals: '9',
              priceUsd: String(usd),
              rateUsd: String(rate),
            },
          };
        });
      if (!satisfiesCoreSchemeContract(casperScheme)) {
        console.error(
          '[pico/x402] Casper standard scheme NOT registered: ' +
            '@make-software/casper-x402 does not satisfy the installed @x402/core ' +
            '(no paymentFlows / defaultAssetTransferMethod). Registering it would ' +
            'make every x402 request 500. WCSPR over standard x402 is disabled; ' +
            'native CSPR via /api/casper/* is unaffected.',
        );
      } else {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        x402Server.register(CASPER_CAIP2 as any, casperScheme as any);
        console.log(`[pico/x402] Casper scheme registered on ${CASPER_CAIP2} (WCSPR)`);
      }
    } catch (error) {
      console.error('[pico/x402] Failed to register Casper scheme:', error);
    }
  }

  try {
    await x402Server.initialize();
    initialized = true;
    console.log('[pico/x402] facilitator ready for all configured networks');
  } catch (error) {
    console.error('[pico/x402] initialization failed:', error);
  }
}

/**
 * Static Bazaar discovery metadata for a route. Supplying it switches
 * withX402 to its keyed routes form, which is what makes the resource
 * index under a path template instead of being skipped.
 *
 * `routePattern` MUST match the served path. On a mismatch @x402/next
 * logs a warning and runs the handler WITHOUT payment, so a typo here
 * gives the content away rather than failing loudly. Covered by the
 * 402-on-unpaid assertion in the route tests.
 */
export interface X402RouteDiscovery {
  /** Next.js route pattern, e.g. '/api/content/[id]'. */
  routePattern: string;
  /** <= 32 printable ASCII chars. */
  serviceName: string;
  /** <= 5 entries, each <= 32 printable ASCII chars. */
  tags?: string[];
  /** Absolute https URL, no loopback host. */
  iconUrl?: string;
  /** Output of declareDiscoveryExtension() — keyed by 'bazaar'. */
  extensions: Record<string, unknown>;
}

/** Per-request paywall config returned by `withDynamicX402`'s resolver. */
export interface DynamicPaywallConfig<M = undefined> {
  price: string;
  /** EVM payout address — omit/null for Casper-only creators */
  payTo: `0x${string}` | null;
  description: string;
  /** '00'-prefixed Casper account hash — adds a WCSPR option when set */
  casperPayTo?: string | null;
  /**
   * Anything the resolver already looked up and `onSettled` will need —
   * handed straight back so recording a settlement costs no second query.
   */
  meta?: M;
}

/**
 * Wraps a Next.js route handler with an x402 paywall whose `payTo` and
 * `price` are computed per request. The wrapped handler only runs after
 * the client has presented a valid X-Payment header for the requested
 * amount; otherwise the client gets back a 402 with the payment
 * requirements and retries via x402-fetch.
 *
 * `resolve` is called once per request and returns the per-request
 * paywall config (or null to bypass the paywall entirely — used to
 * return free preview content for visitors who haven't paid yet).
 *
 * `onSettled` is called once the facilitator has actually settled, with
 * the decoded settlement — real transaction hash, payer and network.
 * The handler itself runs BEFORE settlement, so anything that wants the
 * on-chain truth (recording the payment, crediting the creator) belongs
 * here and not in the handler: a settlement that fails never fires it.
 * It runs in `after()`, so it never delays the paid response.
 */
export function withDynamicX402<M = undefined>(
  handler: (req: NextRequest) => Promise<NextResponse>,
  resolve: (req: NextRequest) => Promise<DynamicPaywallConfig<M> | null>,
  onSettled?: (settle: SettleResponse, meta: M | undefined) => Promise<void>,
  discovery?: X402RouteDiscovery,
) {
  return async function (req: NextRequest) {
    try {
      await ensureX402Ready();

      const config = await resolve(req);
      if (!config) {
        // Free path — no paywall, just run the handler.
        return await handler(req);
      }

      const requestedNet =
        req.headers.get('x-x402-network') ||
        req.headers.get('X-X402-Network') ||
        DEFAULT_NETWORK;
      const targetNetwork = (NETWORK_ALIAS[requestedNet.trim().toLowerCase()] ??
        DEFAULT_NETWORK) as 'eip155:8453' | 'eip155:84532';

      // EVM readiness only matters when the creator actually has an
      // EVM wallet — Casper-only creators skip these checks entirely.
      if (config.payTo) {
        if (!x402Server.hasRegisteredScheme(targetNetwork, 'exact')) {
          return NextResponse.json(
            { error: `Network ${targetNetwork} not registered.` },
            { status: 500 },
          );
        }
        const supportedKind = x402Server.getSupportedKind(2, targetNetwork, 'exact');
        if (!supportedKind) {
          return NextResponse.json(
            { error: `x402 facilitator not ready for ${targetNetwork}.` },
            { status: 500 },
          );
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const accepts: any[] = [];
      if (config.payTo) {
        accepts.push({
          scheme: 'exact' as const,
          price: config.price,
          network: targetNetwork,
          payTo: config.payTo,
        });
      }

      // Multi-chain quote: when the creator has a Casper key and the
      // CSPR.cloud facilitator is configured, the same 402 also offers
      // WCSPR on Casper — the client picks its preferred network.
      if (
        config.casperPayTo &&
        casperX402Enabled() &&
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        x402Server.hasRegisteredScheme(CASPER_CAIP2 as any, 'exact')
      ) {
        accepts.push({
          scheme: 'exact' as const,
          price: config.price,
          network: CASPER_CAIP2,
          payTo: config.casperPayTo,
        });
      }

      // withX402 cannot quote a resource with no rails. Say so plainly
      // rather than letting the library fail somewhere less legible.
      if (accepts.length === 0) {
        return NextResponse.json(
          {
            error:
              'No payment rail available for this resource. The creator has no ' +
              'EVM payout address, and WCSPR over standard x402 is unavailable.',
          },
          { status: 503 },
        );
      }

      // Bazaar discovery rides on the route config: serviceName/tags/
      // iconUrl land on the 402's `resource` object and `extensions`
      // carries the call/response declaration. Agents browsing the index
      // see those; a client paying directly ignores them.
      const routeConfig = {
        accepts,
        description: config.description,
        mimeType: 'application/json',
        ...(discovery
          ? {
              serviceName: discovery.serviceName,
              tags: discovery.tags,
              iconUrl: discovery.iconUrl,
              extensions: discovery.extensions,
            }
          : {}),
      };

      // Keyed form only when a pattern is declared: @x402/next treats a
      // bare config as "matches any path", which is the safe default,
      // while the keyed form gives the index a real route template.
      const wrapped = withX402(
        handler,
        discovery ? { [discovery.routePattern]: routeConfig } : routeConfig,
        x402Server,
        undefined,
        undefined,
        false,
      );

      const response = await wrapped(req);

      // Rate provenance for agents paying under a token-denominated
      // spending cap: the price is fixed in USD, so the WCSPR amount
      // moves with CSPR and an agent needs the rate and its age to size
      // its own headroom. Headers, not accepts[].extra — see the note on
      // the money parser above for why putting them in `extra` broke
      // paid retries. Best-effort: never fail a 402 over provenance.
      if (response.status === 402 && config.casperPayTo && casperX402Enabled()) {
        try {
          const { rate, ageSec, source } = await getCsprUsdQuote();
          response.headers.set('X-Pico-Cspr-Rate-Usd', String(rate));
          response.headers.set('X-Pico-Cspr-Rate-Age-Sec', String(ageSec));
          response.headers.set('X-Pico-Cspr-Rate-Source', source);
        } catch (e) {
          console.warn('[pico/x402] could not attach rate provenance:', e);
        }
      }

      // withX402 settles after the handler returns a <400 response and
      // puts the result in the PAYMENT-RESPONSE header (X-PAYMENT-RESPONSE
      // on v1 clients). Decoding it here is the only place the resource
      // server sees the settled transaction hash.
      if (onSettled) {
        const header =
          response.headers.get('PAYMENT-RESPONSE') ??
          response.headers.get('X-PAYMENT-RESPONSE');
        if (header) {
          after(async () => {
            try {
              const settle = decodePaymentResponseHeader(header);
              if (settle.success) await onSettled(settle, config.meta);
              else console.warn('[pico/x402] settlement reported failure:', settle.errorReason);
            } catch (e) {
              console.error('[pico/x402] could not record settlement:', e);
            }
          });
        }
      }

      return response;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error('[pico/x402] handler failed:', error);
      if (error instanceof Error && error.stack) console.error(error.stack);
      return NextResponse.json(
        { error: `Internal Server Error: ${message}` },
        { status: 500 },
      );
    }
  };
}
