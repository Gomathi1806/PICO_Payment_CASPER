import { db } from '@/db';
import { picoLinks, users } from '@/db/schema';
import { eq, sql } from 'drizzle-orm';
import { isUuid } from '@/lib/utils/uuid';
import { parseAllowedParams } from '@/lib/proxy/origin';
import { notFound } from 'next/navigation';

/**
 * Developer page for a paid endpoint.
 *
 * For a file the selling page is /p/[id] — a title, a teaser and a Pay
 * button aimed at a person. An endpoint is bought by a program, so the
 * page that sells it is a specification: the parameters, the 402 shape,
 * and a call you can paste into a terminal. This is the page a seller
 * links their own developer customers to.
 *
 * It deliberately shows no upstream host and no credential: what the
 * buyer needs is Pico's endpoint, not the seller's.
 *
 * Styling uses the app's own CSS custom properties and `.glass` /
 * `.container` classes — this project has no utility-class framework.
 */

export const dynamic = 'force-dynamic';

async function loadEndpoint(id: string) {
  if (!isUuid(id)) return null;
  const rows = await db
    .select({
      id: picoLinks.id,
      title: picoLinks.title,
      description: picoLinks.description,
      price: picoLinks.price,
      type: picoLinks.type,
      originUrl: picoLinks.originUrl,
      allowedParams: picoLinks.allowedParams,
      creatorHandle: users.handle,
      casperPublicKey: users.casperPublicKey,
    })
    .from(picoLinks)
    .innerJoin(users, sql`${users.id}::text = ${picoLinks.creatorId}`)
    .where(eq(picoLinks.id, id))
    .limit(1);
  return rows[0] ?? null;
}

export default async function EndpointDocs({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ep = await loadEndpoint(id);
  if (!ep || ep.type !== 'API' || !ep.originUrl || !ep.casperPublicKey) notFound();

  const names = parseAllowedParams(ep.allowedParams);
  const path = `/api/casper/content/${ep.id}`;
  const example = names.length ? `${path}?${names.map((n) => `${n}=VALUE`).join('&')}` : path;

  return (
    <main className="container animate-fade" style={S.page}>
      <p style={S.kicker}>Paid endpoint</p>
      <h1 style={S.h1}>{ep.title}</h1>
      <p style={S.lede}>{ep.description}</p>

      <div style={S.facts}>
        <Fact label="Price per call" value={`$${ep.price}`} />
        <Fact label="Protocol" value="x402 · Casper" />
        <Fact label="Account needed" value="None" />
      </div>

      <Section title="Parameters">
        {names.length === 0 ? (
          <p style={S.body}>This endpoint takes no parameters.</p>
        ) : (
          <div className="glass" style={S.paramList}>
            {names.map((n) => (
              <div key={n} style={S.paramRow}>
                <code style={S.code}>{n}</code>
                <span style={S.muted}>query parameter</span>
              </div>
            ))}
          </div>
        )}
        <p style={S.body}>Any other parameter is ignored. One payment buys one call.</p>
      </Section>

      <Section title="1 · Ask what it costs">
        <Pre>{`curl -i "${example}"`}</Pre>
        <p style={S.body}>
          Returns <code style={S.code}>402</code> with an <code style={S.code}>accepts</code>{' '}
          array — the amount in motes, the account to pay, and the transfer memo to use — plus the
          parameters this endpoint expects.
        </p>
      </Section>

      <Section title="2 · Pay, then retry with the proof">
        <Pre>{`curl -i "${example}" \\
  -H "X-Casper-Deploy-Hash: <your deploy hash>"`}</Pre>
        <p style={S.body}>
          Pico verifies the transfer against the Casper node before answering, so a response is
          only ever served for a real, executed transaction. While a deploy is still settling you
          get <code style={S.code}>202</code> with <code style={S.code}>Retry-After</code> — not
          another <code style={S.code}>402</code>, because you do not owe anything twice.
        </p>
      </Section>

      <Section title="3 · From an AI assistant">
        <p style={S.body}>
          Pico ships an MCP server, so an assistant can discover this endpoint, read the quote and
          pay for a call mid-conversation, inside a spend cap you set:
        </p>
        <Pre>{`claude mcp add pico -e PICO_BASE_URL=https://casper.picomicropay.nl \\
  -- node /path/to/pico/agent/mcp-server.js`}</Pre>
      </Section>

      <p style={S.footer}>
        Sold by <strong style={{ color: 'var(--foreground)' }}>{ep.creatorHandle}</strong> · settled
        on Casper · 95% to the seller, enforced by contract.
      </p>
    </main>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="glass" style={S.fact}>
      <div style={S.factLabel}>{label}</div>
      <div style={S.factValue}>{value}</div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={S.section}>
      <h2 style={S.h2}>{title}</h2>
      {children}
    </section>
  );
}

function Pre({ children }: { children: React.ReactNode }) {
  return (
    <pre className="glass" style={S.pre}>
      <code>{children}</code>
    </pre>
  );
}

const mono =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, "Cascadia Mono", "Roboto Mono", monospace';

const S: Record<string, React.CSSProperties> = {
  page: { maxWidth: 760, margin: '0 auto', padding: '64px 24px 96px' },
  kicker: {
    fontSize: 12,
    letterSpacing: '0.14em',
    textTransform: 'uppercase',
    color: 'var(--accent)',
    margin: 0,
  },
  h1: { fontSize: 38, lineHeight: 1.1, margin: '10px 0 0', letterSpacing: '-0.02em' },
  lede: { color: 'var(--text-muted)', fontSize: 17, lineHeight: 1.6, margin: '14px 0 0' },
  facts: { display: 'flex', gap: 12, margin: '32px 0 0', flexWrap: 'wrap' },
  fact: { flex: '1 1 180px', padding: '16px 18px', borderRadius: 16 },
  factLabel: { fontSize: 12, color: 'var(--text-muted)' },
  factValue: { fontSize: 20, fontWeight: 600, marginTop: 6, letterSpacing: '-0.01em' },
  section: { marginTop: 44 },
  h2: {
    fontSize: 13,
    fontWeight: 600,
    letterSpacing: '0.08em',
    textTransform: 'uppercase',
    color: 'var(--text-muted)',
    margin: '0 0 14px',
  },
  body: { color: 'var(--text-muted)', fontSize: 15, lineHeight: 1.65, margin: '12px 0 0' },
  muted: { color: 'var(--text-muted)', fontSize: 13 },
  paramList: { borderRadius: 16, overflow: 'hidden' },
  paramRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 14,
    padding: '12px 18px',
    borderBottom: '1px solid var(--card-border)',
  },
  code: {
    fontFamily: mono,
    fontSize: 13,
    background: 'rgba(255,255,255,0.06)',
    border: '1px solid var(--card-border)',
    borderRadius: 6,
    padding: '2px 6px',
  },
  pre: {
    fontFamily: mono,
    fontSize: 13,
    lineHeight: 1.7,
    padding: '18px 20px',
    borderRadius: 16,
    overflowX: 'auto',
    margin: 0,
    whiteSpace: 'pre',
  },
  footer: {
    marginTop: 56,
    paddingTop: 24,
    borderTop: '1px solid var(--card-border)',
    color: 'var(--text-muted)',
    fontSize: 14,
  },
};
