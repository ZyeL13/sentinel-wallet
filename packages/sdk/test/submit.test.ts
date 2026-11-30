import { describe, expect, it, vi } from "vitest";
import { submitTxWithRetry } from "../src/submit.js";

const NOT_YET_VALID =
  '{"data":{"contents":{"error":["ConwayUtxowFailure (UtxoFailure (OutsideValidityIntervalUTxO (ValidityInterval {invalidBefore = SJust (SlotNo 100)})))"]}}}';

describe("submitTxWithRetry", () => {
  it("retries a not-yet-valid submission and returns the hash once accepted", async () => {
    const submitTx = vi
      .fn()
      .mockRejectedValueOnce(NOT_YET_VALID)
      .mockRejectedValueOnce(NOT_YET_VALID)
      .mockResolvedValueOnce("ab".repeat(32));
    const hash = await submitTxWithRetry({ submitTx } as never, "deadbeef", {
      intervalMs: 1,
    });
    expect(hash).toBe("ab".repeat(32));
    expect(submitTx).toHaveBeenCalledTimes(3);
    // Same bytes every attempt: a retry can never alter the tx terms.
    expect(submitTx).toHaveBeenNthCalledWith(1, "deadbeef");
    expect(submitTx).toHaveBeenNthCalledWith(3, "deadbeef");
  });

  it("fails immediately on any other error", async () => {
    const submitTx = vi.fn().mockRejectedValueOnce(new Error("script evaluation failed"));
    await expect(
      submitTxWithRetry({ submitTx } as never, "deadbeef", { intervalMs: 1 }),
    ).rejects.toThrow(/script evaluation failed/);
    expect(submitTx).toHaveBeenCalledTimes(1);
  });

  it("retries a Koios connection error and returns the hash once accepted", async () => {
    const connErr =
      '{"data":{"contents":{"contents":"Network.Socket.connect: <socket: 14>: does not exist (No such file or directory)","tag":"TxCmdTxSubmitConnectionError"},"tag":"TxSubmitFail"}}';
    const submitTx = vi.fn().mockRejectedValueOnce(connErr).mockResolvedValueOnce("cd".repeat(32));
    const hash = await submitTxWithRetry({ submitTx } as never, "deadbeef", { intervalMs: 1 });
    expect(hash).toBe("cd".repeat(32));
    expect(submitTx).toHaveBeenCalledTimes(2);
  });

  it("a slow first attempt does not consume the whole budget", async () => {
    const slow = async () => {
      await new Promise((r) => setTimeout(r, 70));
      throw new Error("OutsideValidityIntervalUTxO");
    };
    const submitTx = vi.fn().mockImplementationOnce(slow).mockResolvedValueOnce("ee".repeat(32));
    // 50 ms budget: the 70 ms attempt eats it, so no retry happens.
    await expect(
      submitTxWithRetry({ submitTx } as never, "deadbeef", { maxWaitMs: 50, intervalMs: 1 }),
    ).rejects.toThrow(/OutsideValidityInterval/);
    expect(submitTx).toHaveBeenCalledTimes(1);

    const submitTx2 = vi.fn().mockImplementationOnce(slow).mockResolvedValueOnce("ee".repeat(32));
    // 300 ms budget: the slow attempt leaves room to retry and succeed.
    const hash = await submitTxWithRetry({ submitTx: submitTx2 } as never, "deadbeef", {
      maxWaitMs: 300,
      intervalMs: 1,
    });
    expect(hash).toBe("ee".repeat(32));
    expect(submitTx2).toHaveBeenCalledTimes(2);
  });

  it("gives up after maxWaitMs on a persistently early tx", async () => {
    const submitTx = vi.fn().mockRejectedValue(NOT_YET_VALID);
    await expect(
      submitTxWithRetry({ submitTx } as never, "deadbeef", {
        maxWaitMs: 5,
        intervalMs: 1,
      }),
    ).rejects.toBe(NOT_YET_VALID);
    expect(submitTx.mock.calls.length).toBeGreaterThanOrEqual(1);
  });
});
