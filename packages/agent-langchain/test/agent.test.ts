/**
 * LangChain integration tests — OFFLINE only, no chain, no LLM, no keys.
 *
 * The tool is exercised against the SDK's offline builder (completeSync)
 * with fixture UTXOs and a stub provider/submitter. The key property
 * under test: a policy-violating proposal comes back as a structured SDK
 * rejection and NOTHING is signed or submitted.
 *
 * Addresses come from the public BIP39 test mnemonic ("abandon" x11 +
 * "about") — no real funds, test vector only.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { MeshWallet, resolvePaymentKeyHash } from "@meshsdk/core";
import type { KoiosProvider, UTxO } from "@meshsdk/core";
import {
  loadBlueprint,
  policyDatumToCbor,
  sentinelDatumToCbor,
} from "@sentinel-wallet/sdk";
import type { Blueprint, PolicyDatum, SpendState } from "@sentinel-wallet/sdk";
import { LangChainSentinelAdapter } from "../src/adapter.js";
import { createSentinelSpendTool, executeSentinelSpend } from "../src/sentinel-tool.js";

const TEST_MNEMONIC = [
  "abandon", "abandon", "abandon", "abandon", "abandon", "abandon",
  "abandon", "abandon", "abandon", "abandon", "abandon", "about",
] as unknown as string[];

const POLICY_ID = "aa".repeat(28);
const NAME_HEX = "53454e54494e454c";
// Aiken-verified sentinel address for policy "aa"*28 / name "SENTINEL".
// Re-derived after the RT-01/RT06-01 fix (new spend validator code).
const SENTINEL_ADDRESS = "addr_test1wph70pxjss6a7xg7e44as26nslv66e7nhcw88fn097z2l5s7xz38y";
const BLUEPRINT_PATH = new URL("../../../contracts/plutus.json", import.meta.url).pathname;

let blueprint: Blueprint;
let agentAddress: string;
let agentPkh: string;

const lovelace = (n: number): Array<{ unit: string; quantity: string }> => [
  { unit: "lovelace", quantity: String(n) },
];

function utxo(
  txHash: string,
  outputIndex: number,
  address: string,
  amount: Array<{ unit: string; quantity: string }>,
  plutusData?: string,
): UTxO {
  return {
    input: { txHash, outputIndex },
    output: { address, amount, ...(plutusData ? { plutusData } : {}) },
  } as UTxO;
}

function testPolicy(destPkh: string): PolicyDatum {
  return {
    ownerPkh: "aa".repeat(28),
    agentPkh: "11".repeat(28),
    maxTxLovelace: 5_000_000n,
    maxWindowSpending: 20_000_000n,
    allowedDestinations: [destPkh],
    allowedAssetPolicies: [],
    agentExpiryMs: 1_799_999_999_000,
    cooldownMs: 3_600_000,
    windowMs: 432_000_000,
    policyVersion: 1,
  };
}

const testState: SpendState = {
  ownerPkh: "aa".repeat(28),
  lastSpendMs: 0,
  windowStartMs: 1_764_000_000_000,
  windowSpend: 0n,
  nonce: 0,
  frozen: false,
};

interface StubProvider {
  calls: { submit: number; sign: number };
  fetchAddressUTxOs: (address: string) => Promise<UTxO[]>;
  submitTx: (signed: string) => Promise<string>;
}

function makeAdapter(stub: StubProvider): LangChainSentinelAdapter {
  const policy = testPolicy(agentPkh);
  const config = {
    network: "Preprod" as const,
    sentinelAddress: SENTINEL_ADDRESS,
    policyAddress: agentAddress,
    policyNft: { policyId: POLICY_ID, assetNameHex: NAME_HEX },
  };
  const nftUnit = `${POLICY_ID}${NAME_HEX}`;
  const policyUtxo = utxo("03".repeat(32), 0, agentAddress, [
    ...lovelace(2_000_000),
    { unit: nftUnit, quantity: "1" },
  ], policyDatumToCbor(policy));
  const walletUtxo = utxo("01".repeat(32), 0, SENTINEL_ADDRESS, lovelace(10_000_000),
    sentinelDatumToCbor({ kind: "WalletFunds", ownerPkh: "aa".repeat(28) }));
  const stateUtxo = utxo("02".repeat(32), 0, SENTINEL_ADDRESS, lovelace(2_000_000),
    sentinelDatumToCbor({ kind: "SpendState", state: testState }));
  const collateralUtxo = utxo("04".repeat(32), 0, agentAddress, lovelace(5_000_000));
  const payerUtxos = [
    utxo("05".repeat(32), 0, agentAddress, lovelace(10_000_000)),
    utxo("06".repeat(32), 0, agentAddress, lovelace(10_000_000)),
  ];
  stub.fetchAddressUTxOs = async (address: string) => {
    if (address === agentAddress) return [policyUtxo, collateralUtxo, ...payerUtxos];
    if (address === SENTINEL_ADDRESS) return [walletUtxo, stateUtxo];
    return [];
  };
  const adapter = new LangChainSentinelAdapter(
    {
      config,
      blueprint,
      provider: stub as unknown as KoiosProvider,
      agentAddress,
      signWithAgentKey: async (hex) => {
        stub.calls.sign += 1;
        return hex;
      },
      submitTx: async () => {
        stub.calls.submit += 1;
        throw new Error("submitTx must not be called in offline tests");
      },
      offline: true,
    },
    "11".repeat(28),
  );
  adapter.setPayerUtxos([collateralUtxo, ...payerUtxos]);
  return adapter;
}

function makeStub(): StubProvider {
  return {
    calls: { submit: 0, sign: 0 },
    fetchAddressUTxOs: async () => [],
    submitTx: async () => {
      throw new Error("submitTx must not be called in offline tests");
    },
  };
}

beforeAll(async () => {
  blueprint = loadBlueprint(BLUEPRINT_PATH);
  const wallet = new MeshWallet({
    networkId: 0,
    key: { type: "mnemonic", words: TEST_MNEMONIC },
  });
  await wallet.init();
  agentAddress = await wallet.getChangeAddress();
  agentPkh = resolvePaymentKeyHash(agentAddress);
});

describe("sentinel_spend tool schema", () => {
  it("is named sentinel_spend with a structured schema", async () => {
    const stub = makeStub();
    const adapter = makeAdapter(stub);
    const tool = createSentinelSpendTool(adapter, { offline: true });
    expect(tool.name).toBe("sentinel_spend");
    expect(tool.description).toMatch(/rejection/i);
    const parsed = await tool.schema.parseAsync({ to: agentAddress, amountLovelace: 1_000_000 });
    expect(parsed.amountLovelace).toBe(1_000_000);
    await expect(
      tool.schema.parseAsync({ to: agentAddress, amountLovelace: 0 }),
    ).rejects.toThrow();
    await expect(
      tool.schema.parseAsync({ to: agentAddress, amountLovelace: -5 }),
    ).rejects.toThrow();
  });
});

describe("sentinel_spend offline execution", () => {
  it("surfaces an over-limit spend as a structured SDK rejection WITHOUT submitting", async () => {
    const stub = makeStub();
    const adapter = makeAdapter(stub);
    const result = await executeSentinelSpend(
      adapter,
      { to: agentAddress, amountLovelace: 6_000_000 },
      { offline: true },
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.rejected).toBe(true);
    expect(result.stage).toBe("sdk");
    expect(result.reasons.join(" ")).toMatch(/exceeds max_tx_lovelace/);
    // Nothing was signed or submitted — the rejection happened before building.
    expect(stub.calls.sign).toBe(0);
    expect(stub.calls.submit).toBe(0);
  });

  it("builds a valid 1 tADA spend offline without submitting", async () => {
    const stub = makeStub();
    const adapter = makeAdapter(stub);
    const result = await executeSentinelSpend(
      adapter,
      { to: agentAddress, amountLovelace: 1_000_000 },
      { offline: true },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected success, got ${JSON.stringify(result)}`);
    expect(result.txHash).toBe("offline-no-submission");
    expect(result.nextState.nonce).toBe(1);
    expect(result.totalSpendLovelace).toBe("1000000");
    expect(stub.calls.submit).toBe(0);
  });

  it("the LangChain tool returns the rejection as JSON the LLM can read", async () => {
    const stub = makeStub();
    const adapter = makeAdapter(stub);
    const tool = createSentinelSpendTool(adapter, { offline: true });
    const raw = await tool.invoke({ to: agentAddress, amountLovelace: 6_000_000 });
    const parsed = JSON.parse(raw as string) as { ok: boolean; stage?: string; reasons?: string[] };
    expect(parsed.ok).toBe(false);
    expect(parsed.stage).toBe("sdk");
    expect(parsed.reasons?.join(" ")).toMatch(/exceeds max_tx_lovelace/);
    expect(stub.calls.submit).toBe(0);
  });
});
