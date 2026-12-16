import { declareDiscoveryExtension, validateDiscoveryExtension } from '@x402/extensions/bazaar';

/**
 * Bazaar discovery metadata for Pico's paid routes.
 *
 * The x402 Bazaar is Coinbase's discovery index for paid HTTP resources:
 * an agent that wants to buy something searches the index rather than
 * being handed a URL. A resource only shows up there if BOTH hold:
 *
 *   1. Its 402 carries an `extensions.bazaar` declaration saying how the
 *      endpoint is called and what it returns. That is what this builds.
 *
 *   2. The facilitator that verifies and settles the payment feeds the
 *      index. Only CDP's does. Checked 16 Dec 2026:
 *        api.cdp.coinbase.com/platform/v2/x402/discovery/resources -> 200
 *        www.x402.org/facilitator/discovery/resources              -> 404
 *
 * So this declaration is necessary but NOT sufficient: with no
 * CDP_API_KEY_ID / CDP_API_KEY_SECRET set, Pico advertises itself
 * correctly to every client and still never gets indexed. See
 * cdpConfigured() in ./x402-config.
 *
 * Field limits are the bazaar spec's service-metadata rules. Invalid
 * values are soft-dropped by the facilitator, not rejected, so a typo
 * here costs a silently missing field rather than an error:
 *   serviceName  non-empty printable ASCII, <= 32 chars
 *   tags         <= 5 entries, each printable ASCII <= 32 chars
 *   iconUrl      absolute http(s), <= 2048 chars, no IP literal/loopback
 */

/** Public origin used for absolute metadata URLs. Must not be loopback:
 *  the spec drops localhost icons, so dev falls back to production. */
function publicOrigin(): string {
  const raw = process.env.PICO_BASE_URL?.trim().replace(/\/+$/, '');
  if (raw && raw.startsWith('https://') && !raw.includes('localhost')) return raw;
  return 'https://casper.picomicropay.nl';
}

/** <= 32 printable ASCII. */
export const PICO_SERVICE_NAME = 'Pico';

/** Max 5, each <= 32 printable ASCII. Ordered most to least specific. */
export const PICO_TAGS = [
  'pay-per-unlock',
  'micropayments',
  'creator-content',
  'casper',
  'paywall',
];

export const PICO_ICON_URL = `${publicOrigin()}/pico-logo-128.png`;

/**
 * The unlock route's declaration: a GET with no query or body input —
 * the link id is a path parameter, which the route pattern carries — and
 * a JSON body revealing the gated URL once settlement succeeds.
 */
export const PICO_UNLOCK_DISCOVERY = declareDiscoveryExtension({
  // No `method` key: DeclareDiscoveryExtensionInput omits it (the
  // library's own JSDoc examples still show it). The server extension
  // fills the method in from the live request context instead.
  pathParams: { id: '9d006f21-f163-4bf1-8c1b-80ad8ec6eda8' },
  pathParamsSchema: {
    properties: {
      id: {
        type: 'string',
        description:
          'Pico link id (UUID). Browse the catalogue at ' +
          'GET /api/casper/discover to pick one.',
      },
    },
    required: ['id'],
  },
  output: {
    example: {
      contentUrl: 'https://example.com/the-gated-file.pdf',
      title: 'Agent demo: market data sample',
      type: 'PDF',
    },
    schema: {
      type: 'object',
      properties: {
        contentUrl: { type: 'string', description: 'The unlocked resource URL' },
        title: { type: 'string' },
        type: { type: 'string', description: 'PDF | LINK | TEXT' },
      },
      required: ['contentUrl', 'title'],
    },
  },
});

/** Route pattern for the unlock endpoint, in Next.js bracket form.
 *  withX402 keys its route config by this so the Bazaar indexes the
 *  resource under a template rather than one entry per link id.
 *  It MUST match the served path: on a mismatch @x402/next logs a
 *  warning and runs the handler WITHOUT payment. */
export const PICO_UNLOCK_ROUTE = '/api/content/[id]';

// Catch a malformed declaration in dev rather than shipping a resource
// the index quietly refuses. Never throws: a bad declaration must not
// take the paywall down with it.
if (process.env.NODE_ENV !== 'production') {
  try {
    const result = validateDiscoveryExtension(PICO_UNLOCK_DISCOVERY.bazaar);
    if (!result.valid) {
      console.warn('[pico/bazaar] discovery declaration is invalid:', result.errors);
    }
  } catch (e) {
    console.warn('[pico/bazaar] could not validate discovery declaration:', e);
  }
}
