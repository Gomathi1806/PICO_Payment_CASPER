/**
 * Paid-proxy origin fetch.
 *
 * A pico_link of type 'API' does not resolve to stored content. Once a
 * payment is verified on-chain, Pico forwards the caller's request to the
 * seller's own endpoint and returns that response — so the seller sells a
 * *computed* answer ("score this address") rather than a fixed file, and
 * writes no payment code of their own.
 *
 * Everything here is written on the assumption that the caller is hostile:
 *
 *  • Only params on the seller's allowlist are forwarded. The caller can
 *    never add, rename or override an upstream parameter.
 *  • The origin URL comes from the seller's row, never from the request,
 *    so the caller cannot point Pico at another host (SSRF).
 *  • Only https origins are allowed, and loopback/private hosts are
 *    refused outright, so Pico cannot be used to reach internal services.
 *  • The upstream credential is read from a server env var named by the
 *    row. The credential is never stored in the database, never logged,
 *    and never included in a response or an error.
 *  • Responses are bounded by a timeout and a byte cap, so a slow or
 *    enormous upstream cannot hold a request open or exhaust memory.
 */

const ORIGIN_TIMEOUT_MS = 10_000;
const MAX_ORIGIN_BYTES = 1_000_000; // 1 MB

export type OriginSpec = {
  originUrl: string | null;
  originAuthEnv: string | null;
  originAuthHeader: string | null;
  allowedParams: string | null;
};

export type OriginResult =
  | { ok: true; status: number; contentType: string; body: unknown }
  | { ok: false; status: number; error: string };

/** Hosts that must never be reachable through the proxy. */
function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal')) return true;
  if (h === '[::1]' || h === '::1') return true;
  // IPv4 literals in private / loopback / link-local / CGNAT ranges.
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;           // link-local, incl. cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }
  return false;
}

/** The params this endpoint accepts — what the 402 advertises to agents. */
export function parseAllowedParams(allowedParams: string | null): string[] {
  if (!allowedParams) return [];
  return allowedParams
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
}

/** True when this link sells a computed response rather than stored content. */
export function isProxyLink(link: { type?: string | null; originUrl?: string | null }): boolean {
  return link.type === 'API' && Boolean(link.originUrl);
}

/**
 * Call the seller's endpoint on behalf of a caller who has already paid.
 *
 * `callerParams` is the paid request's own query string; only the keys the
 * seller allowlisted are passed on, and each at most once.
 */
export async function fetchOrigin(
  spec: OriginSpec,
  callerParams: URLSearchParams,
): Promise<OriginResult> {
  if (!spec.originUrl) {
    return { ok: false, status: 500, error: 'Endpoint is not configured.' };
  }

  let url: URL;
  try {
    url = new URL(spec.originUrl);
  } catch {
    return { ok: false, status: 500, error: 'Endpoint is not configured.' };
  }

  if (url.protocol !== 'https:') {
    return { ok: false, status: 500, error: 'Endpoint is not configured.' };
  }
  if (isBlockedHost(url.hostname)) {
    return { ok: false, status: 500, error: 'Endpoint is not configured.' };
  }

  // Forward only what the seller allowlisted — `get` takes the first value,
  // so a repeated param cannot smuggle a second one upstream.
  for (const name of parseAllowedParams(spec.allowedParams)) {
    const value = callerParams.get(name);
    if (value !== null) url.searchParams.set(name, value);
  }

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (spec.originAuthEnv) {
    const credential = process.env[spec.originAuthEnv];
    if (!credential) {
      // Named but absent: fail closed rather than calling unauthenticated.
      console.error(
        `[pico/proxy] env var ${spec.originAuthEnv} is not set; refusing to call origin`,
      );
      return { ok: false, status: 502, error: 'Endpoint is not available.' };
    }
    headers[spec.originAuthHeader || 'Authorization'] = credential;
  }

  let res: Response;
  try {
    res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(ORIGIN_TIMEOUT_MS),
      redirect: 'error', // a redirect could leave the allowed host
      cache: 'no-store',
    });
  } catch (e) {
    // Never surface the upstream URL or the failure detail to the caller:
    // it can carry the query, the host, and occasionally the credential.
    console.error('[pico/proxy] origin fetch failed:', e);
    return { ok: false, status: 502, error: 'Endpoint did not respond.' };
  }

  const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
  const text = await readCapped(res);
  if (text === null) {
    return { ok: false, status: 502, error: 'Endpoint response was too large.' };
  }

  if (!res.ok) {
    console.error(`[pico/proxy] origin returned ${res.status}`);
    return { ok: false, status: 502, error: `Endpoint returned ${res.status}.` };
  }

  if (contentType.includes('application/json')) {
    try {
      return { ok: true, status: res.status, contentType, body: JSON.parse(text) };
    } catch {
      return { ok: false, status: 502, error: 'Endpoint returned malformed JSON.' };
    }
  }
  return { ok: true, status: res.status, contentType, body: text };
}

/** Read a response body, giving up past MAX_ORIGIN_BYTES. */
async function readCapped(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > MAX_ORIGIN_BYTES) return null;

  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_ORIGIN_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    joined.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(joined);
}
