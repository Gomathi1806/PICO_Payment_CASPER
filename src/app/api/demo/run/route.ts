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

const PER_VISITOR_PER_HOUR = 3;
const GLOBAL_PER_HOUR = 30;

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
      mine: sql<number>`count(*) filter (where ${demoRuns.ipHash} = ${ipHash})::int`,
      all: sql<number>`count(*)::int`,
    })
    .from(demoRuns)
    .where(sql`${demoRuns.createdAt} > now() - interval '1 hour'`);

  if ((counts?.mine ?? 0) >= PER_VISITOR_PER_HOUR) {
    return Response.json(
      { error: `That's ${PER_VISITOR_PER_HOUR} runs in an hour — the demo wallet needs a rest. Try again shortly.` },
      { status: 429 },
    );
  }
  if ((counts?.all ?? 0) >= GLOBAL_PER_HOUR) {
    return Response.json(
      { error: 'The demo is busy right now. Try again in a few minutes.' },
      { status: 429 },
    );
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
        for await (const step of runDemoAgent(baseUrl, linkId, params ?? {})) {
          if (step.step === 'paid') deployHash = step.deployHash;
          if (step.step === 'answer') status = 'completed';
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
