import { describe, expect, it } from "vitest";
import { mConStr, serializeData } from "@meshsdk/core";
import {
  decodePolicyDatum,
  decodeSentinelDatum,
  encodeRedeemer,
  policyDatumToCbor,
  sentinelDatumToCbor,
  validatePolicyDatum,
} from "../src/datum.js";
import type { PolicyDatum } from "../src/types.js";
import { OWNER, samplePolicy, sampleState } from "./fixtures.js";


describe("policy datum codec", () => {
  it("round-trips through CBOR", () => {
    const decoded = decodePolicyDatum(policyDatumToCbor(samplePolicy));
    expect(decoded).toEqual(samplePolicy);
  });

  it("rejects a wrong constructor", () => {
    const cbor = sentinelDatumToCbor({ kind: "SpendState", state: sampleState });
    expect(() => decodePolicyDatum(cbor)).toThrow(/expected constructor 0, got 1/);
  });

  it("rejects truncated / garbage CBOR", () => {
    expect(() => decodePolicyDatum("deadbeef")).toThrow();
    expect(() => decodePolicyDatum("")).toThrow();
  });

  it("validates a good policy with no problems", () => {
    expect(validatePolicyDatum(samplePolicy)).toEqual([]);
  });

  it("flags version, empty destinations, window < max_tx", () => {
    const bad: PolicyDatum = {
      ...samplePolicy,
      policyVersion: 2,
      allowedDestinations: [],
      maxWindowSpending: 1n,
    };
    const problems = validatePolicyDatum(bad);
    expect(problems.join(" ")).toMatch(/policy_version/);
    expect(problems.join(" ")).toMatch(/allowed_destinations/);
    expect(problems.join(" ")).toMatch(/max_window_spending/);
  });

  it("flags owner == agent", () => {
    expect(validatePolicyDatum({ ...samplePolicy, agentPkh: OWNER }).join(" ")).toMatch(
      /must differ/,
    );
  });
});

describe("sentinel datum codec", () => {
  it("round-trips WalletFunds", () => {
    const decoded = decodeSentinelDatum(sentinelDatumToCbor({ kind: "WalletFunds", ownerPkh: OWNER }));
    expect(decoded).toEqual({ kind: "WalletFunds", ownerPkh: OWNER });
  });

  it("round-trips SpendState frozen=false and frozen=true", () => {
    for (const frozen of [false, true]) {
      const state = { ...sampleState, frozen, nonce: 3, windowSpend: 5_000_000n };
      const decoded = decodeSentinelDatum(
        sentinelDatumToCbor({ kind: "SpendState", state }),
      );
      expect(decoded).toEqual({ kind: "SpendState", state });
    }
  });

  it("rejects an unknown constructor", () => {
    // Constr 2 with no fields is not a SentinelDatum.
    const cbor = serializeData(mConStr(2, []), "Mesh");
    expect(() => decodeSentinelDatum(cbor)).toThrow(/unknown constructor/);
  });
});

describe("redeemer codec", () => {
  it("encodes each redeemer to a distinct constructor", () => {
    const cbor = (r: string) =>
      // @ts-expect-error dynamic check in test
      JSON.stringify(encodeRedeemer(r));
    expect(cbor("AgentSpend")).toContain('"alternative":0');
    expect(cbor("OwnerFreeze")).toContain('"alternative":1');
    expect(cbor("OwnerUnfreeze")).toContain('"alternative":2');
    expect(cbor("OwnerRecover")).toContain('"alternative":3');
  });
});
