import { beforeAll, describe, expect, it } from "vitest";
import { MeshWallet } from "@meshsdk/core";
import type { UTxO } from "@meshsdk/core";
import { DEST, samplePolicy, sampleState } from "./fixtures.js";
import {
  SENTINEL_TOKEN_NAME_HEX,
  buildAgentSpendTx,
  buildFreezeTx,
  buildRecoverTx,
  buildSetupTx,
  loadBlueprint,
  policyMintScript,
  sentinelScript,
} from "../src/txbuild.js";
import type { Blueprint, ChainRefs } from "../src/txbuild.js";
import type { SentinelConfig } from "../src/types.js";

/**
 * Offline tx-build tests: `completeSync()` (no provider, declared exUnits).
 * These prove the builder assembles the intended structure; they do NOT
 * prove ledger acceptance — that needs the Preprod demo (Phase 5).
 *
 * Addresses come from the public BIP39 test mnemonic ("abandon" x11 +
 * "about") — no real funds, test vector only.
 */
const TEST_MNEMONIC = [
  "abandon", "abandon", "abandon", "abandon", "abandon", "abandon",
  "abandon", "abandon", "abandon", "abandon", "abandon", "about",
] as unknown as string[];

const POLICY_ID = "aa".repeat(28);
// Aiken-verified sentinel address for policy "aa"*28 / name "SENTINEL".
const SENTINEL_ADDRESS = "addr_test1wzkcq83vzk8nzhdflns50q2n8d9efmtd0kyvphcr84cc3fcuduuhp";
// Mesh-derived mint policy id for seed ("bb"*32, 0) — see policyMintScript
// doc comment for why it differs from Aiken's e91bbd49… (indefinite CBOR).
const MESH_MINT_POLICY_ID = "30dd58c8c7227260a68305beef3eb8162ff690605af0d748590cff5a";

let blueprint: Blueprint;
let agentAddress: string;
let ownerAddress: string;

function utxo(txHash: string, outputIndex: number, address: string, amount: Array<{ unit: string; quantity: string }>): UTxO {
  return {
    input: { txHash, outputIndex },
    output: { address, amount },
  } as UTxO;
}

function lovelace(n: number) {
  return [{ unit: "lovelace", quantity: String(n) }];
}

function baseConfig(): SentinelConfig {
  return {
    network: "Preprod",
    sentinelAddress: SENTINEL_ADDRESS,
    policyAddress: ownerAddress,
    policyNft: { policyId: POLICY_ID, assetNameHex: SENTINEL_TOKEN_NAME_HEX },
  };
}

function refs(): ChainRefs {
  return {
    walletUtxo: utxo("01".repeat(32), 0, SENTINEL_ADDRESS, lovelace(10_000_000)),
    stateUtxo: utxo("02".repeat(32), 0, SENTINEL_ADDRESS, lovelace(2_000_000)),
    policyUtxo: utxo("03".repeat(32), 0, ownerAddress, [
      ...lovelace(2_000_000),
      { unit: `${POLICY_ID}${SENTINEL_TOKEN_NAME_HEX}`, quantity: "1" },
    ]),
    collateralUtxo: utxo("04".repeat(32), 0, agentAddress, lovelace(5_000_000)),
    payerUtxos: [
      utxo("05".repeat(32), 0, agentAddress, lovelace(10_000_000)),
      utxo("06".repeat(32), 0, agentAddress, lovelace(10_000_000)),
    ],
  };
}

beforeAll(async () => {
  blueprint = loadBlueprint("../../contracts/plutus.json");
  const agentWallet = new MeshWallet({
    networkId: 0,
    key: { type: "mnemonic", words: TEST_MNEMONIC },
  });
  await agentWallet.init();
  agentAddress = await agentWallet.getChangeAddress();
  const ownerWallet = new MeshWallet({
    networkId: 0,
    key: { type: "mnemonic", words: TEST_MNEMONIC },
  });
  await ownerWallet.init();
  ownerAddress = await ownerWallet.getChangeAddress();
  // Both wallets use the same mnemonic in this test (addresses equal is
  // fine — the builder only needs valid bech32 fee-payer addresses).
  expect(agentAddress.startsWith("addr_test1")).toBe(true);
});

describe("blueprint / parameterisation", () => {
  it("loads both validators from plutus.json", () => {
    expect(blueprint.spendCbor.length).toBeGreaterThan(1000);
    expect(blueprint.mintCbor.length).toBeGreaterThan(100);
  });

  it("sentinelScript address matches aiken blueprint apply", () => {
    const { address } = sentinelScript(blueprint, POLICY_ID, SENTINEL_TOKEN_NAME_HEX);
    expect(address).toBe(SENTINEL_ADDRESS);
  });

  it("policyMintScript derives the Mesh policy id for a seed", () => {
    const { policyId } = policyMintScript(blueprint, "bb".repeat(32), 0);
    expect(policyId).toBe(MESH_MINT_POLICY_ID);
  });
});

describe("buildAgentSpendTx (offline)", () => {
  const lowerMs = 1_764_003_600_000;
  const upperMs = lowerMs + 600_000;

  it("builds a valid spend: hex tx, next state nonce+1, correct totals", async () => {
    const { txHex, nextState, totalSpend } = await buildAgentSpendTx(
      {
        config: baseConfig(),
        blueprint,
        policy: samplePolicy,
        state: sampleState,
        refs: refs(),
        payments: [{ address: ownerAddress, recipientPkh: DEST, lovelace: 1_000_000n }],
        agentAddress,
        validityLowerMs: lowerMs,
        validityUpperMs: upperMs,
      },
      { offline: true },
    );
    expect(txHex).toMatch(/^[0-9a-f]+$/);
    expect(txHex.startsWith("84")).toBe(true); // CBOR tx = 4-element array
    expect(txHex.length).toBeGreaterThan(400);
    expect(totalSpend).toBe(1_000_000n);
    expect(nextState.nonce).toBe(1);
    expect(nextState.lastSpendMs).toBe(lowerMs);
    expect(nextState.windowSpend).toBe(1_000_000n);
    expect(nextState.frozen).toBe(false);
  });

  it("snaps the spend instant to the slot start (ledger lower bound)", async () => {
    // Regression (Preprod 2026-11-30): the ledger converts invalidBefore to
    // the START of the enclosing slot, and the validator requires
    // new_state.last_spend_ms == that lower bound exactly. A raw Date.now()
    // is up to 999 ms late, so buildAgentSpendTx must use the slot start.
    const { nextState } = await buildAgentSpendTx(
      {
        config: baseConfig(),
        blueprint,
        policy: samplePolicy,
        state: sampleState,
        refs: refs(),
        payments: [{ address: ownerAddress, recipientPkh: DEST, lovelace: 1_000_000n }],
        agentAddress,
        validityLowerMs: lowerMs + 437,
        validityUpperMs: upperMs,
      },
      { offline: true },
    );
    expect(nextState.lastSpendMs).toBe(lowerMs);
  });

  it("rejects a spend over max_tx before building", async () => {
    await expect(
      buildAgentSpendTx(
        {
          config: baseConfig(),
          blueprint,
          policy: samplePolicy,
          state: sampleState,
          refs: refs(),
          payments: [{ address: ownerAddress, recipientPkh: DEST, lovelace: 6_000_000n }],
          agentAddress,
          validityLowerMs: lowerMs,
          validityUpperMs: upperMs,
        },
        { offline: true },
      ),
    ).rejects.toThrow(/spend rejected by SDK inspection/);
  });

  it("rejects a spend from a frozen wallet", async () => {
    await expect(
      buildAgentSpendTx(
        {
          config: baseConfig(),
          blueprint,
          policy: samplePolicy,
          state: { ...sampleState, frozen: true },
          refs: refs(),
          payments: [{ address: ownerAddress, recipientPkh: DEST, lovelace: 1_000_000n }],
          agentAddress,
          validityLowerMs: lowerMs,
          validityUpperMs: upperMs,
        },
        { offline: true },
      ),
    ).rejects.toThrow(/frozen/);
  });

  it("rejects an unauthorised destination", async () => {
    await expect(
      buildAgentSpendTx(
        {
          config: baseConfig(),
          blueprint,
          policy: samplePolicy,
          state: sampleState,
          refs: refs(),
          payments: [{ address: ownerAddress, recipientPkh: "cc".repeat(28), lovelace: 1_000_000n }],
          agentAddress,
          validityLowerMs: lowerMs,
          validityUpperMs: upperMs,
        },
        { offline: true },
      ),
    ).rejects.toThrow(/not in allowed_destinations/);
  });
});

describe("buildFreezeTx / buildRecoverTx (offline)", () => {
  it("builds a freeze tx with flipped state", async () => {
    const { txHex, nextState } = await buildFreezeTx(
      {
        config: baseConfig(),
        blueprint,
        policy: samplePolicy,
        state: sampleState,
        stateUtxo: refs().stateUtxo,
        collateralUtxo: refs().collateralUtxo,
        ownerUtxos: refs().payerUtxos,
        ownerAddress,
      },
      "freeze",
      { offline: true },
    );
    expect(txHex).toMatch(/^[0-9a-f]+$/);
    expect(txHex.startsWith("84")).toBe(true);
    expect(nextState.frozen).toBe(true);
    expect(nextState.nonce).toBe(1);
  });

  it("rejects freezing an already-frozen wallet", async () => {
    await expect(
      buildFreezeTx(
        {
          config: baseConfig(),
          blueprint,
          policy: samplePolicy,
          state: { ...sampleState, frozen: true },
          stateUtxo: refs().stateUtxo,
          collateralUtxo: refs().collateralUtxo,
          ownerUtxos: refs().payerUtxos,
          ownerAddress,
        },
        "freeze",
        { offline: true },
      ),
    ).rejects.toThrow(/already frozen/);
  });

  it("builds an unfreeze tx from a frozen state", async () => {
    const { nextState } = await buildFreezeTx(
      {
        config: baseConfig(),
        blueprint,
        policy: samplePolicy,
        state: { ...sampleState, frozen: true, nonce: 4 },
        stateUtxo: refs().stateUtxo,
        collateralUtxo: refs().collateralUtxo,
        ownerUtxos: refs().payerUtxos,
        ownerAddress,
      },
      "unfreeze",
      { offline: true },
    );
    expect(nextState.frozen).toBe(false);
    expect(nextState.nonce).toBe(5);
  });

  it("builds a recovery tx paying all wallet funds to the owner", async () => {
    const { txHex, recoveredLovelace } = await buildRecoverTx(
      {
        config: baseConfig(),
        blueprint,
        policy: samplePolicy,
        walletUtxos: [refs().walletUtxo],
        collateralUtxo: refs().collateralUtxo,
        ownerUtxos: refs().payerUtxos,
        ownerAddress,
      },
      { offline: true },
    );
    expect(txHex).toMatch(/^[0-9a-f]+$/);
    expect(recoveredLovelace).toBe(10_000_000n);
  });
});

describe("buildSetupTx (offline)", () => {
  it("builds mint + policy + state creation, policy id self-consistent", async () => {
    const seed = utxo("bb".repeat(32), 0, ownerAddress, lovelace(10_000_000));
    const { txHex, policyId, sentinelAddress } = await buildSetupTx(
      {
        config: baseConfig(),
        blueprint,
        policy: samplePolicy,
        seedUtxo: seed,
        collateralUtxo: refs().collateralUtxo,
        ownerUtxos: refs().payerUtxos,
        ownerAddress,
      },
      { offline: true },
    );
    expect(txHex).toMatch(/^[0-9a-f]+$/);
    expect(txHex.startsWith("84")).toBe(true);
    expect(policyId).toBe(MESH_MINT_POLICY_ID);
    // The sentinel address is derived from THIS mint's policy id, not the
    // placeholder "aa"*28 — so it differs from SENTINEL_ADDRESS by design.
    expect(sentinelAddress).toBe(sentinelScript(blueprint, policyId, SENTINEL_TOKEN_NAME_HEX).address);
    expect(sentinelAddress).not.toBe(SENTINEL_ADDRESS);
  });
});
