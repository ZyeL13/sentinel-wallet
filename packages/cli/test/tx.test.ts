import { describe, expect, it } from "vitest";
import type { UTxO } from "@meshsdk/core";
import { largestWalletUtxo } from "../src/tx.js";

function utxo(txHash: string, lovelace: bigint): UTxO {
  return {
    input: { txHash, outputIndex: 0 },
    output: {
      address: "addr_test1qz...",
      amount: [{ unit: "lovelace", quantity: lovelace.toString() }],
    },
  } as UTxO;
}

describe("largestWalletUtxo", () => {
  it("picks the largest UTXO regardless of list order", () => {
    const small = utxo("aa".repeat(32), 8_000_000n);
    const big = utxo("bb".repeat(32), 100_000_000n);
    const mid = utxo("cc".repeat(32), 25_000_000n);
    // Provider list order is oldest-first: the big one comes last.
    expect(largestWalletUtxo([small, mid, big])).toBe(big);
    expect(largestWalletUtxo([big, mid, small])).toBe(big);
  });

  it("returns the only UTXO when there is one", () => {
    const only = utxo("aa".repeat(32), 2_000_000n);
    expect(largestWalletUtxo([only])).toBe(only);
  });

  it("returns null for an empty list", () => {
    expect(largestWalletUtxo([])).toBeNull();
  });
});
