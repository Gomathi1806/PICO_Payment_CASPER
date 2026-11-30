import { NextRequest } from 'next/server';
import { createHash } from 'node:crypto';
import { db } from '@/db';
import { demoRuns } from '@/db/schema';
import { sql } from 'drizzle-orm';
import { runDemoAgent, type DemoStep } from '@/lib/casper/demo-agent';

/**
 * Runs the public agent demo and streams each step as it happens.
 *
 * Every run spends real testnet CSPR from a server-held key, so this is
 * throttled twice: a small per-visitor allowance so one person cannot
 * drain the wallet, and a global ceiling so a crowd cannot either.
 * Testnet CSPR is free to replace, but a demo that has run dry is still
 * a broken demo — and it would break in front of exactly the audience
 * it exists for.
 *
 * Steps are newline-delimited JSON so the page can render each beat the
 * moment it lands, rather than staring at a spinner for thirty seconds.
 */

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// A demo exists to be tried, so these are generous. They only guard the
// wallet against being drained, which is why only runs that actually
// *paid* are counted — a run that failed before signing cost nothing and
// must not eat someone's allowance.
const PER_VISITOR_PER_HOUR = 10;
const GLOBAL_PER_HOUR = 60;

/** Salted so the table never holds anything that identifies a visitor. */
function hashIp(req: NextRequest): string {
  const ip =
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    'unknown';
  const salt = process.env.AUTH_SECRET ?? 'pico-demo';
  return createHash('sha256').update(`${salt}:${ip}`).digest('hex').slice(0, 32);
}

export async function POST(req: NextRequest) {
  const { linkId, params } = (await req.json().catch(() => ({}))) as {
    linkId?: string;
    params?: Record<string, string>;
  };
  if (!linkId) {
    return Response.json({ error: 'linkId is required.' }, { status: 400 });
  }

  const ipHash = hashIp(req);

  const [counts] = await db
    .select({
      mine: sql<number>`count(*) filter (where ${demoRuns.ipHash} = ${ipHash} and ${demoRuns.deployHash} is not null)::int`,
      all: sql<number>`count(*) filter (where ${demoRuns.deployHash} is not null)::int`,
    })
    .from(demoRuns)
    .where(sql`${demoRuns.createdAt} > now() - interval '1 hour'`);

  const throttled =
    (counts?.mine ?? 0) >= PER_VISITOR_PER_HOUR || (counts?.all ?? 0) >= GLOBAL_PER_HOUR;

  // Throttled is not the same as broken. Replay the most recent real
  // run instead of refusing: a visitor still sees a true, complete loop,
  // marked as a replay. This page gets forwarded to people who will try
  // it once — a dead end in front of them is the expensive failure.
  let replayDeployHash: string | undefined;
  if (throttled) {
    const [last] = await db
      .select({ deployHash: demoRuns.deployHash })
      .from(demoRuns)
      .where(sql`${demoRuns.deployHash} is not null and ${demoRuns.status} = 'completed'`)
      .orderBy(sql`${demoRuns.createdAt} desc`)
      .limit(1);
    if (!last?.deployHash) {
      return Response.json(
        { error: 'The demo wallet is resting. Try again in a few minutes.' },
        { status: 429 },
      );
    }
    replayDeployHash = last.deployHash;
  }

  const [run] = await db.insert(demoRuns).values({ ipHash }).returning({ id: demoRuns.id });

  const baseUrl = req.nextUrl.origin;
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (s: DemoStep) => controller.enqueue(encoder.encode(JSON.stringify(s) + '\n'));
      let deployHash: string | null = null;
      let status = 'failed';
      try {
        for await (const step of runDemoAgent(baseUrl, linkId, params ?? {}, replayDeployHash)) {
          if (step.step === 'paid' && !replayDeployHash) deployHash = step.deployHash;
          if (step.step === 'answer') status = replayDeployHash ? 'replayed' : 'completed';
          send(step);
        }
      } catch (e) {
        console.error('[pico/demo-run]', e);
        send({ step: 'error', message: 'The demo run failed. Please try again.' });
      } finally {
        controller.close();
        try {
          await db
            .update(demoRuns)
            .set({ deployHash, status })
            .where(sql`${demoRuns.id} = ${run.id}`);
        } catch (e) {
          console.warn('[pico/demo-run] could not record outcome:', e);
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
