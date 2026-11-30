/**
 * Sentinel SDK — submission with retries for transient provider failures.
 *
 * Two transient failure modes hit live on Koios Preprod 2026-11-30:
 *
 * 1. NOT-YET-VALID: a tx built with `invalidBefore = slot(now)` reaches
 *    the submitter while the chain tip is still a few slots behind that
 *    slot. The ledger rejects it with OutsideValidityIntervalUTxO even
 *    though the tx is well formed and becomes valid seconds later.
 * 2. CONNECTION: the submit endpoint itself fails —
 *    `TxCmdTxSubmitConnectionError: Network.Socket.connect ... does not
 *    exist`, i.e. Koios's node socket was briefly unreachable. The tx
 *    bytes never reached the ledger.
 *
 * Both are retried with the IDENTICAL signed tx (the bytes never change,
 * so a retry cannot double-spend or alter terms) for up to `maxWaitMs`
 * (default 180 s). The budget is deliberately generous: on 2026-11-30
 * the Koios node's tip lagged wall-clock time by ~75 s, so a tx built
 * "now" needed more than 60 s before the node would accept it — a 60 s
 * budget expired just before the interval opened. Any other error —
 * script failure, bad inputs, a duplicate/mempool rejection — fails
 * immediately. A connection error after the node already accepted the tx
 * surfaces on retry as a duplicate rejection, which is also immediate —
 * and the caller can then check the chain (fetchTxInfo) to see that the
 * tx actually landed.
 */
import type { ISubmitter } from "@meshsdk/core";

function errorText(error: unknown): string {
  return typeof error === "string" ? error : ((error as Error)?.message ?? String(error));
}

function isRetryableSubmitError(error: unknown): boolean {
  const text = errorText(error);
  return (
    /outsidevalidityinterval/i.test(text) ||
    /TxSubmitConnectionError/i.test(text) ||
    /socket/i.test(text) ||
    /ECONN|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN/i.test(text) ||
    /fetch failed|network error|502|503|504/i.test(text)
  );
}

export async function submitTxWithRetry(
  submitter: ISubmitter,
  signedTx: string,
  opts: { maxWaitMs?: number; intervalMs?: number } = {},
): Promise<string> {
  const maxWaitMs = opts.maxWaitMs ?? 180_000;
  const intervalMs = opts.intervalMs ?? 5_000;
  const startedAt = Date.now();
  for (;;) {
    try {
      return await submitter.submitTx(signedTx);
    } catch (e) {
      if (!isRetryableSubmitError(e) || Date.now() - startedAt >= maxWaitMs) throw e;
      // The tx is either not valid yet or never reached the ledger.
      // Wait and submit the same bytes again.
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

/** Backwards-compatible name for the original validity-only retry. */
export const submitTxWithValidityRetry = submitTxWithRetry;
