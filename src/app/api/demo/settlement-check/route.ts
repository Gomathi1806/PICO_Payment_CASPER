import { NextRequest, NextResponse } from 'next/server';
import { getDeployExecution, parseTransferDeploy } from '@/lib/casper/server';
import { motesToCspr } from '@/lib/casper/config';

/**
 * Demo upstream for the paid-proxy rail: a Casper settlement check.
 *
 * Give it a deploy hash and it answers, from the node, whether that
 * deploy executed and what it moved. This exists to be *sold* — it is
 * the origin that a pico_link of type 'API' points at, so the whole
 * paid loop can be exercised end to end without involving a third
 * party's service or their terms.
 *
 * It is a reference implementation, not a customer. It is also a real
 * question an agent might genuinely pay a cent to have answered:
 * "did the payment I just made actually settle, and for how much?"
 *
 *   GET /api/demo/settlement-check?deployHash=<64 hex chars>
 *
 * Note this route is deliberately unpaid and public. The paywall is
 * not its job — Pico's proxy endpoint sits in front of it and takes
 * payment before ever calling here, exactly as a seller's own API
 * would sit behind Pico.
 */

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const deployHash = req.nextUrl.searchParams
    .get('deployHash')
    ?.trim()
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '');

  if (!deployHash || deployHash.length !== 64) {
    return NextResponse.json(
      { error: 'Pass deployHash as 64 hexadecimal characters.' },
      { status: 400 },
    );
  }

  try {
    const execution = await getDeployExecution(deployHash);

    if (!execution.found) {
      // "Not found" is NOT "never happened". Casper nodes serve deploys
      // from a limited history window — observed to be roughly a week on
      // testnet — so a real, successful settlement from a month ago
      // answers exactly the same way as a hash that was never submitted.
      // A settlement checker that conflated the two would be worse than
      // useless, so say what is actually known.
      return NextResponse.json({
        deployHash,
        settled: null,
        status: 'unknown',
        summary:
          'This node has no record of the deploy. It was either never submitted, or it has aged out of the node history window — these are indistinguishable over RPC.',
        hint: 'For older deploys, check a block explorer, which keeps a full archive.',
      });
    }

    if (!execution.executed) {
      return NextResponse.json({
        deployHash,
        settled: false,
        status: 'pending',
        summary: 'The deploy is known to the node but has not executed yet.',
      });
    }

    if (!execution.success) {
      return NextResponse.json({
        deployHash,
        settled: false,
        status: 'failed',
        errorMessage: execution.errorMessage,
        summary: 'The deploy executed and failed.',
      });
    }

    // Executed successfully. If it was a native transfer, say what moved.
    let transfer: Record<string, string> | null = null;
    try {
      const { details } = parseTransferDeploy({ deploy: execution.deployJson });
      transfer = {
        from: details.senderPublicKeyHex,
        to: details.targetHex,
        amountMotes: details.amountMotes.toString(),
        amountCspr: motesToCspr(details.amountMotes),
        chain: details.chainName,
        transferId: details.transferId?.toString() ?? 'none',
      };
    } catch {
      // Not a native transfer, or a shape this parser does not cover.
      // The settlement verdict above is still correct and useful.
    }

    return NextResponse.json({
      deployHash,
      settled: true,
      status: 'executed',
      transfer,
      summary: transfer
        ? `Settled: ${transfer.amountCspr} CSPR from ${transfer.from.slice(0, 10)}… to ${transfer.to.slice(0, 10)}…`
        : 'Settled: the deploy executed successfully.',
    });
  } catch (error) {
    console.error('[pico/demo] settlement check failed:', error);
    return NextResponse.json({ error: 'Could not reach the Casper node.' }, { status: 502 });
  }
}
