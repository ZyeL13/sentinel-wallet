import { describe, expect, it, vi } from "vitest";
import { retryingFetcher } from "../src/fetch.js";

const utxo = (txHash: string) => ({
  input: { txHash, outputIndex: 0 },
  output: { address: "addr_test1qz...", amount: [{ unit: "lovelace", quantity: "1000000" }] },
});

describe("retryingFetcher", () => {
  it("returns the first non-empty read after empty ones", async () => {
    const fetchAddressUTxOs = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([utxo("aa".repeat(32))]);
    const wrapped = retryingFetcher({ fetchAddressUTxOs } as never, { delayMs: 1 });
    const utxos = await wrapped.fetchAddressUTxOs("addr_test1qz...");
    expect(utxos).toHaveLength(1);
    expect(fetchAddressUTxOs).toHaveBeenCalledTimes(3);
  });

  it("retries after throws and surfaces the last error when all fail", async () => {
    const fetchAddressUTxOs = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce([utxo("bb".repeat(32))]);
    const wrapped = retryingFetcher({ fetchAddressUTxOs } as never, { delayMs: 1 });
    expect(await wrapped.fetchAddressUTxOs("addr_test1qz...")).toHaveLength(1);
    expect(fetchAddressUTxOs).toHaveBeenCalledTimes(2);

    const alwaysFail = vi.fn().mockRejectedValue(new Error("down"));
    const wrapped2 = retryingFetcher({ fetchAddressUTxOs: alwaysFail } as never, { attempts: 2, delayMs: 1 });
    // A total outage surfaces as an error, never as a fake empty address.
    await expect(wrapped2.fetchAddressUTxOs("addr_test1qz...")).rejects.toThrow(/down/);
    expect(alwaysFail).toHaveBeenCalledTimes(2);
  });

  it("returns [] for a genuinely empty address after all attempts", async () => {
    const fetchAddressUTxOs = vi.fn().mockResolvedValue([]);
    const wrapped = retryingFetcher({ fetchAddressUTxOs } as never, { attempts: 2, delayMs: 1 });
    expect(await wrapped.fetchAddressUTxOs("addr_test1qz...")).toEqual([]);
    expect(fetchAddressUTxOs).toHaveBeenCalledTimes(2);
  });

  it("retries fetchTxInfo on throw and passes other methods through", async () => {
    const fetchTxInfo = vi.fn().mockRejectedValueOnce(new Error("flaky")).mockResolvedValueOnce({ block: "zz" });
    const submitTx = vi.fn().mockResolvedValue("hash");
    const wrapped = retryingFetcher({ fetchTxInfo, submitTx } as never, { delayMs: 1 });
    expect(await wrapped.fetchTxInfo("cc".repeat(32))).toEqual({ block: "zz" });
    expect(fetchTxInfo).toHaveBeenCalledTimes(2);
    // Submission is never wrapped/retried: it passes straight through.
    expect(await wrapped.submitTx("deadbeef")).toBe("hash");
    expect(submitTx).toHaveBeenCalledTimes(1);
  });
});
