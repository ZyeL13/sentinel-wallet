/**
 * Sentinel SDK — a retrying read wrapper for Mesh fetchers.
 *
 * The provider's address-UTXO reads are intermittently wrong: observed
 * live on Koios Preprod 2026-11-30, `fetchAddressUTxOs` returned `[]` for
 * addresses holding UTXOs (and once threw inside Mesh's own error
 * handler), roughly 1 read in 5 for a few minutes, then recovered on its
 * own while direct Koios REST calls kept working. A single empty read
 * makes the CLI conclude "wallet not initialised" and aborts a live run —
 * or worse, could make a builder pick the wrong UTXOs.
 *
 * This wrapper retries read methods (fetchAddressUTxOs, fetchTxInfo)
 * on throw OR on an empty UTXO list, up to `attempts` (default 3) with
 * `delayMs` (default 3000 ms) between tries. A genuinely empty address
 * just costs the extra attempts and still returns []. Only READS are
 * wrapped — submission is never retried blindly (see submit.ts).
 */
import type { IFetcher, ISubmitter, TransactionInfo, UTxO } from "@meshsdk/core";

export interface RetryFetcherOptions {
  attempts?: number;
  delayMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function retryingFetcher<T extends IFetcher & Partial<ISubmitter>>(
  fetcher: T,
  opts: RetryFetcherOptions = {},
): T {
  const attempts = opts.attempts ?? 3;
  const delayMs = opts.delayMs ?? 3000;

  async function retryUtxos(address: string): Promise<UTxO[]> {
    let last: UTxO[] = [];
    let lastError: unknown = null;
    for (let i = 0; i < attempts; i++) {
      try {
        const utxos = await fetcher.fetchAddressUTxOs(address);
        lastError = null;
        if (utxos.length > 0) return utxos;
        last = utxos;
      } catch (e) {
        // Transport error or a provider-side blip: retry.
        lastError = e;
      }
      if (i < attempts - 1) await sleep(delayMs);
    }
    // Every attempt threw: surface the outage instead of pretending the
    // address is empty. An empty-but-successful read returns [].
    if (lastError) throw lastError;
    return last;
  }

  async function retryTxInfo(txHash: string): Promise<TransactionInfo> {
    let lastError: unknown = new Error(`fetchTxInfo failed for ${txHash}`);
    for (let i = 0; i < attempts; i++) {
      try {
        return await fetcher.fetchTxInfo(txHash);
      } catch (e) {
        lastError = e;
      }
      if (i < attempts - 1) await sleep(delayMs);
    }
    throw lastError;
  }

  return new Proxy(fetcher, {
    get(target, prop, receiver) {
      if (prop === "fetchAddressUTxOs") return (address: string) => retryUtxos(address);
      if (prop === "fetchTxInfo") return (txHash: string) => retryTxInfo(txHash);
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as T;
}
