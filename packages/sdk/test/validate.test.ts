import { describe, expect, it } from "vitest";
import { computeNextState, inspectAgentSpend, inspectOwnerAction } from "../src/validate.js";
import type { SpendProposal } from "../src/types.js";
import { AGENT, DEST, OTHER, samplePolicy, sampleState } from "./fixtures.js";


function proposal(over: Partial<SpendProposal> = {}): SpendProposal {
  return {
    payments: [{ recipientPkh: DEST, lovelace: 1_000_000n, assets: [] }],
    signers: [AGENT],
    validityLowerMs: 1_764_000_100_000,
    validityUpperMs: 1_764_000_200_000,
    mintsAssets: false,
    consumesState: true,
    recreatesState: true,
    nextNonce: 1,
    ...over,
  };
}

describe("inspectAgentSpend — happy path", () => {
  it("accepts a permitted spend and computes the next state", () => {
    const r = inspectAgentSpend(samplePolicy, sampleState, proposal());
    expect(r.valid).toBe(true);
    expect(r.reasons).toEqual([]);
    expect(r.spendThisTx).toBe(1_000_000n);
    expect(r.nextState).toMatchObject({ nonce: 1, windowSpend: 1_000_000n, frozen: false });
  });
});

describe("inspectAgentSpend — rejections", () => {
  it("rejects a missing agent signature", () => {
    const r = inspectAgentSpend(samplePolicy, sampleState, proposal({ signers: [OTHER] }));
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/agent signature missing/);
  });

  it("rejects an expired agent", () => {
    const r = inspectAgentSpend(
      samplePolicy,
      sampleState,
      proposal({ validityUpperMs: samplePolicy.agentExpiryMs + 1 }),
    );
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/expired/);
  });

  it("rejects an unbounded validity interval", () => {
    const r = inspectAgentSpend(samplePolicy, sampleState, proposal({ validityUpperMs: null }));
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/unbounded/);
  });

  it("rejects a frozen wallet", () => {
    const r = inspectAgentSpend(samplePolicy, { ...sampleState, frozen: true }, proposal());
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/frozen/);
  });

  it("rejects a spend over max_tx_lovelace", () => {
    const r = inspectAgentSpend(
      samplePolicy,
      sampleState,
      proposal({ payments: [{ recipientPkh: DEST, lovelace: 5_000_001n, assets: [] }] }),
    );
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/max_tx_lovelace/);
  });

  it("rejects an unauthorised destination", () => {
    const r = inspectAgentSpend(
      samplePolicy,
      sampleState,
      proposal({ payments: [{ recipientPkh: OTHER, lovelace: 1_000_000n, assets: [] }] }),
    );
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/not in allowed_destinations/);
  });

  it("rejects non-ADA assets leaving the wallet (v1 ADA-only)", () => {
    const r = inspectAgentSpend(
      samplePolicy,
      sampleState,
      proposal({
        payments: [
          {
            recipientPkh: DEST,
            lovelace: 1_000_000n,
            assets: [{ policyId: "ff".repeat(28), assetName: "544f4b454e", quantity: 1n }],
          },
        ],
      }),
    );
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/allowed_asset_policies/);
  });

  it("rejects minting", () => {
    const r = inspectAgentSpend(samplePolicy, sampleState, proposal({ mintsAssets: true }));
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/must not mint/);
  });

  it("rejects a spend that skips the state transition", () => {
    const noConsume = inspectAgentSpend(samplePolicy, sampleState, proposal({ consumesState: false }));
    expect(noConsume.reasons.join(" ")).toMatch(/must consume/);
    const noRecreate = inspectAgentSpend(samplePolicy, sampleState, proposal({ recreatesState: false }));
    expect(noRecreate.reasons.join(" ")).toMatch(/must recreate/);
  });

  it("rejects a stale state nonce (replay)", () => {
    const r = inspectAgentSpend(samplePolicy, sampleState, proposal({ nextNonce: 0 }));
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/nonce must advance/);
  });

  it("rejects a cooldown violation", () => {
    const state = { ...sampleState, lastSpendMs: 1_764_000_100_000, nonce: 1 };
    const r = inspectAgentSpend(
      samplePolicy,
      state,
      proposal({ validityLowerMs: 1_764_000_100_000 + 60_000, nextNonce: 2 }),
    );
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/cooldown/);
  });

  it("accepts a spend exactly at the cooldown boundary", () => {
    const state = { ...sampleState, lastSpendMs: 1_764_000_100_000, nonce: 1 };
    const r = inspectAgentSpend(
      samplePolicy,
      state,
      proposal({ validityLowerMs: 1_764_000_100_000 + samplePolicy.cooldownMs, nextNonce: 2 }),
    );
    expect(r.valid).toBe(true);
  });

  it("rejects a spend over the window cap", () => {
    const state = { ...sampleState, windowSpend: 19_500_000n };
    const r = inspectAgentSpend(samplePolicy, state, proposal());
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/max_window_spending/);
  });

  it("rejects a state owned by someone else", () => {
    const r = inspectAgentSpend(samplePolicy, { ...sampleState, ownerPkh: OTHER }, proposal());
    expect(r.valid).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/does not match policy owner/);
  });
});

describe("window rollover", () => {
  it("resets cumulative spend when the window has passed", () => {
    const state = { ...sampleState, windowSpend: 19_000_000n, nonce: 5 };
    const spendMs = sampleState.windowStartMs + samplePolicy.windowMs + 1_000;
    const next = computeNextState(samplePolicy, state, 1_000_000n, spendMs);
    expect(next.windowSpend).toBe(1_000_000n);
    expect(next.windowStartMs).toBe(spendMs);
    expect(next.nonce).toBe(6);
  });

  it("accumulates inside the window", () => {
    const state = { ...sampleState, windowSpend: 2_000_000n, nonce: 5 };
    const next = computeNextState(samplePolicy, state, 1_000_000n, sampleState.windowStartMs + 1_000);
    expect(next.windowSpend).toBe(3_000_000n);
    expect(next.windowStartMs).toBe(sampleState.windowStartMs);
  });

  it("a spend after rollover is accepted even when the old window was full", () => {
    const state = { ...sampleState, windowSpend: 20_000_000n, nonce: 5 };
    const spendMs = sampleState.windowStartMs + samplePolicy.windowMs + 1_000;
    const r = inspectAgentSpend(
      samplePolicy,
      state,
      proposal({ validityLowerMs: spendMs, validityUpperMs: spendMs + 100_000, nextNonce: 6 }),
    );
    expect(r.valid).toBe(true);
    expect(r.nextState?.windowSpend).toBe(1_000_000n);
  });
});

describe("inspectOwnerAction", () => {
  it("requires the owner key", () => {
    expect(inspectOwnerAction(samplePolicy, sampleState, "freeze", AGENT).join(" ")).toMatch(/owner signature/);
  });

  it("allows freeze/unfreeze transitions and blocks repeats", () => {
    expect(inspectOwnerAction(samplePolicy, sampleState, "freeze", samplePolicy.ownerPkh)).toEqual([]);
    expect(
      inspectOwnerAction(samplePolicy, { ...sampleState, frozen: true }, "freeze", samplePolicy.ownerPkh).join(" "),
    ).toMatch(/already frozen/);
    expect(inspectOwnerAction(samplePolicy, sampleState, "unfreeze", samplePolicy.ownerPkh).join(" ")).toMatch(
      /not frozen/,
    );
  });

  it("recovery may only pay the owner", () => {
    expect(
      inspectOwnerAction(samplePolicy, sampleState, "recover", samplePolicy.ownerPkh, OTHER).join(" "),
    ).toMatch(/only pay the owner/);
    expect(
      inspectOwnerAction(samplePolicy, sampleState, "recover", samplePolicy.ownerPkh, samplePolicy.ownerPkh),
    ).toEqual([]);
  });
});
