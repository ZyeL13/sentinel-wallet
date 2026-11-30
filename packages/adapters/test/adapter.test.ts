import { describe, expect, it } from "vitest";
import { inspectAgentSpend } from "@sentinel-wallet/sdk";
import type { PolicyDatum, SpendState } from "@sentinel-wallet/sdk";
import type {
  AgentFrameworkAdapter,
  SpendOutcome,
  SpendRequest,
} from "../src/index.js";

/** Minimal reference adapter: inspect via the SDK, never rewrite the request. */
class ReferenceAdapter implements AgentFrameworkAdapter {
  readonly framework = "reference";
  constructor(readonly agentPkh: string) {}
  async proposeSpend(
    request: SpendRequest,
    policy: PolicyDatum,
    state: SpendState,
  ): Promise<SpendOutcome> {
    const inspection = inspectAgentSpend(policy, state, {
      payments: request.payments,
      signers: [this.agentPkh],
      validityLowerMs: 1_764_003_600_000,
      validityUpperMs: 1_764_004_200_000,
      mintsAssets: false,
      consumesState: true,
      recreatesState: true,
      nextNonce: state.nonce + 1,
    });
    if (!inspection.valid || !inspection.nextState) {
      return { rejected: true, stage: "sdk", reasons: inspection.reasons, inspection };
    }
    return {
      rejected: false,
      unsignedTxCbor: "deadbeef",
      inspection,
      nextState: inspection.nextState,
    };
  }
}

const OWNER = "aa".repeat(28);
const AGENT = "11".repeat(28);
const DEST = "bb".repeat(28);

const policy: PolicyDatum = {
  ownerPkh: OWNER,
  agentPkh: AGENT,
  maxTxLovelace: 5_000_000n,
  maxWindowSpending: 20_000_000n,
  allowedDestinations: [DEST],
  allowedAssetPolicies: [],
  agentExpiryMs: 1_799_999_999_000,
  cooldownMs: 3_600_000,
  windowMs: 432_000_000,
  policyVersion: 1,
};

const state: SpendState = {
  ownerPkh: OWNER,
  lastSpendMs: 0,
  windowStartMs: 1_764_000_000_000,
  windowSpend: 0n,
  nonce: 0,
  frozen: false,
};

describe("ReferenceAdapter (contract)", () => {
  it("accepts a valid spend and carries the next state", async () => {
    const adapter = new ReferenceAdapter(AGENT);
    const out = await adapter.proposeSpend(
      { payments: [{ address: "addr_test1...", recipientPkh: DEST, lovelace: 1_000_000n, assets: [] }] },
      policy,
      state,
    );
    expect(out.rejected).toBe(false);
    if (!out.rejected) {
      expect(out.nextState.nonce).toBe(1);
      expect(out.nextState.windowSpend).toBe(1_000_000n);
    }
  });

  it("rejects an over-limit spend with the SDK reasons, unrewritten", async () => {
    const adapter = new ReferenceAdapter(AGENT);
    const out = await adapter.proposeSpend(
      { payments: [{ address: "addr_test1...", recipientPkh: DEST, lovelace: 6_000_000n, assets: [] }] },
      policy,
      state,
    );
    expect(out.rejected).toBe(true);
    if (out.rejected) {
      expect(out.stage).toBe("sdk");
      expect(out.reasons.join(" ")).toMatch(/max_tx_lovelace/);
    }
  });
});
