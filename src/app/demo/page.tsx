'use client';

import { useState, useRef } from 'react';

/**
 * The public agent demo — watch an AI agent buy one API call.
 *
 * Built to be filmed and to be forwarded: one button, one screen, and
 * each step appearing as it actually happens rather than a spinner
 * followed by a result. The payment is real, on Casper testnet, and the
 * deploy hash links out to the explorer so nothing has to be taken on
 * trust.
 */

const LINK_ID = process.env.NEXT_PUBLIC_DEMO_LINK_ID ?? '9d006f21-f163-4bf1-8c1b-80ad8ec6eda8';
const ASK_ABOUT = '614e3c5526f98ab3b708758f1063a61bbb4c5302e8311d1095f2ad300f729787';

type Step = Record<string, unknown> & { step: string };

export default function DemoPage() {
  const [steps, setSteps] = useState<Step[]>([]);
  const [running, setRunning] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);

  async function run() {
    setSteps([]);
    setRunning(true);
    try {
      const res = await fetch('/api/demo/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ linkId: LINK_ID, params: { deployHash: ASK_ABOUT } }),
      });

      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}));
        setSteps([{ step: 'error', message: body.error ?? `HTTP ${res.status}` }]);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const step = JSON.parse(line) as Step;
            setSteps((prev) => {
              const last = prev.at(-1)?.step;
              // 'settling' repeats while the chain catches up, and 'paid'
              // is the resolved form of 'paying' — in both cases replace
              // the line in place so one step stays one row on screen.
              if (
                (step.step === 'settling' && last === 'settling') ||
                (step.step === 'paid' && last === 'paying')
              ) {
                return [...prev.slice(0, -1), step];
              }
              return [...prev, step];
            });
            requestAnimationFrame(() =>
              logRef.current?.scrollTo({ top: logRef.current.scrollHeight, behavior: 'smooth' }),
            );
          } catch {
            /* a partial line — the next chunk completes it */
          }
        }
      }
    } catch {
      setSteps((prev) => [...prev, { step: 'error', message: 'Lost connection to the demo.' }]);
    } finally {
      setRunning(false);
    }
  }

  return (
    <main className="container animate-fade" style={S.page}>
      <p style={S.kicker}>Live demo · Casper testnet</p>
      <h1 style={S.h1}>Watch an AI agent buy one API call</h1>
      <p style={S.lede}>
        No account, no signup, no human in the loop. The agent asks what one call costs, pays from
        its own wallet on Casper, and gets an answer that did not exist until it paid for it. The
        payment is real and you can check it on chain.
      </p>

      <button onClick={run} disabled={running} className="btn btn-primary" style={S.button}>
        {running ? 'Running…' : 'Run the agent'}
      </button>

      <div ref={logRef} className="glass" style={S.log}>
        {steps.length === 0 && !running && (
          <p style={S.empty}>The run appears here, step by step.</p>
        )}
        {steps.map((s, i) => (
          <Line key={i} s={s} />
        ))}
      </div>

      <p style={S.footnote}>
        Pays about $0.01 in testnet CSPR per run, capped in code before anything is signed. The
        endpoint behind this is Pico&rsquo;s own — a reference implementation, not a customer.
      </p>
    </main>
  );
}

function Line({ s }: { s: Step }) {
  const t = (k: string) => String(s[k] ?? '');
  switch (s.step) {
    case 'wallet':
      return (
        <Row n="1" title="The agent has its own wallet">
          <Mono>{t('account').slice(0, 24)}…</Mono> · balance {t('balanceCspr')} CSPR
        </Row>
      );
    case 'quote':
      return (
        <Row n="2" title="It asks what one call costs">
          <strong style={{ color: 'var(--foreground)' }}>
            ${t('priceUsd')} · {t('amountCspr')} CSPR
          </strong>
          {Array.isArray(s.params) && s.params.length > 0 && (
            <>
              {' '}
              · needs <Mono>{(s.params as string[]).join(', ')}</Mono>
            </>
          )}
        </Row>
      );
    case 'policy':
      return (
        <Row n="3" title="Spending policy is checked before signing" ok={s.allowed === true}>
          {t('note')}
        </Row>
      );
    case 'paying':
      return <Row n="4" title="Signing and broadcasting the payment">on Casper testnet…</Row>;
    case 'paid':
      return (
        <Row n="4" title={s.replay ? 'Paid — replaying an earlier run' : 'Paid'} ok>
          <a href={t('explorerUrl')} target="_blank" rel="noopener noreferrer" style={S.link}>
            <Mono>{t('deployHash').slice(0, 28)}…</Mono> ↗
          </a>
          {s.replay === true && (
            <div style={S.replayNote}>
              The demo wallet is resting, so this reuses a real payment made a little earlier.
              Everything else you are seeing is live.
            </div>
          )}
        </Row>
      );
    case 'settling':
      return (
        <Row n="5" title="Retrying with the proof">
          waiting for the chain to confirm (attempt {t('attempt')})…
        </Row>
      );
    case 'answer':
      return (
        <Row n="6" title="The answer it bought" ok>
          <pre style={S.pre}>{JSON.stringify(s.result, null, 2)}</pre>
        </Row>
      );
    case 'error':
      return (
        <Row n="!" title="Stopped" bad>
          {t('message')}
        </Row>
      );
    default:
      return null;
  }
}

function Row({
  n,
  title,
  children,
  ok,
  bad,
}: {
  n: string;
  title: string;
  children: React.ReactNode;
  ok?: boolean;
  bad?: boolean;
}) {
  const accent = bad ? '#ff473d' : ok ? 'var(--success)' : 'var(--text-muted)';
  return (
    <div style={S.row}>
      <span style={{ ...S.badge, borderColor: accent, color: accent }}>{n}</span>
      <div style={{ minWidth: 0 }}>
        <div style={S.rowTitle}>{title}</div>
        <div style={S.rowBody}>{children}</div>
      </div>
    </div>
  );
}

function Mono({ children }: { children: React.ReactNode }) {
  return <code style={S.mono}>{children}</code>;
}

const monoFamily =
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
  h1: { fontSize: 38, lineHeight: 1.12, margin: '10px 0 0', letterSpacing: '-0.02em' },
  lede: { color: 'var(--text-muted)', fontSize: 17, lineHeight: 1.6, margin: '16px 0 0' },
  button: { marginTop: 28, minWidth: 180 },
  log: {
    marginTop: 24,
    padding: '8px 4px',
    borderRadius: 20,
    minHeight: 220,
    maxHeight: 460,
    overflowY: 'auto',
  },
  empty: { color: 'var(--text-muted)', fontSize: 14, textAlign: 'center', padding: '72px 0' },
  row: { display: 'flex', gap: 14, padding: '14px 18px', alignItems: 'flex-start' },
  badge: {
    flex: '0 0 auto',
    width: 26,
    height: 26,
    borderRadius: 999,
    border: '1px solid',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: 12,
    fontWeight: 600,
    marginTop: 2,
  },
  rowTitle: { fontSize: 14, fontWeight: 600 },
  rowBody: {
    color: 'var(--text-muted)',
    fontSize: 13.5,
    marginTop: 4,
    lineHeight: 1.55,
    wordBreak: 'break-word',
  },
  mono: { fontFamily: monoFamily, fontSize: 12.5 },
  link: { color: 'var(--accent)', textDecoration: 'none' },
  pre: {
    fontFamily: monoFamily,
    fontSize: 12.5,
    lineHeight: 1.6,
    margin: '8px 0 0',
    padding: '12px 14px',
    borderRadius: 12,
    background: 'rgba(255,255,255,0.04)',
    border: '1px solid var(--card-border)',
    overflowX: 'auto',
    color: 'var(--foreground)',
  },
  footnote: { marginTop: 24, color: 'var(--text-muted)', fontSize: 13, lineHeight: 1.6 },
  replayNote: {
    marginTop: 8,
    padding: '8px 12px',
    borderRadius: 10,
    background: 'rgba(255,255,255,0.04)',
    border: '1px solid var(--card-border)',
    fontSize: 12.5,
    lineHeight: 1.5,
  },
};
