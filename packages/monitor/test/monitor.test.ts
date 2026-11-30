import { describe, expect, it } from "vitest";
import { SentinelMonitor } from "../src/index.js";

describe("SentinelMonitor", () => {
  it("counts SDK vs chain rejections separately", () => {
    const m = new SentinelMonitor();
    m.record({ kind: "spend_rejected_sdk", reasons: ["destination not allowed"] });
    m.record({ kind: "spend_rejected_sdk", reasons: ["over max_tx"] });
    m.record({ kind: "spend_rejected_chain", txHash: "ab".repeat(32), reasons: ["script failed"] });
    const s = m.snapshot();
    expect(s.spendsRejectedSdk).toBe(2);
    expect(s.spendsRejectedChain).toBe(1);
  });

  it("tracks confirmed spend, freeze state and policy version", () => {
    const m = new SentinelMonitor();
    m.record({ kind: "spend_confirmed", txHash: "ab".repeat(32), lovelace: "1000000" });
    m.record({ kind: "spend_confirmed", txHash: "cd".repeat(32), lovelace: "2000000" });
    m.record({ kind: "wallet_frozen" });
    m.record({ kind: "policy_updated", detail: { policyVersion: 1, agentExpiryMs: 1799999999000 } });
    m.record({ kind: "state_changed", detail: { nonce: 4, frozen: true } });
    const s = m.snapshot();
    expect(s.spendsConfirmed).toBe(2);
    expect(s.confirmedWindowSpendLovelace).toBe("3000000");
    expect(s.frozen).toBe(true);
    expect(s.policyVersion).toBe(1);
    expect(s.lastStateNonce).toBe(4);
    expect(s.lastSpendAt).not.toBeNull();
  });

  it("emits JSONL with one object per line", () => {
    const m = new SentinelMonitor();
    m.record({ kind: "spend_accepted_sdk", lovelace: "500000" });
    const lines = m.toJsonl().trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).kind).toBe("spend_accepted_sdk");
  });

  it("warns on agent expiry only when expiry is known and near", () => {
    const m = new SentinelMonitor();
    expect(m.agentExpiryWarning(Date.now())).toBe(false);
    m.record({ kind: "policy_updated", detail: { agentExpiryMs: Date.now() + 3600_000 } });
    expect(m.agentExpiryWarning(Date.now())).toBe(true);
    expect(m.agentExpiryWarning(Date.now(), 60_000)).toBe(false);
  });

  it("counts non-spend tx lifecycle separately from spends", () => {
    const m = new SentinelMonitor();
    m.record({ kind: "tx_submitted", txHash: "ab".repeat(32), detail: { op: "wallet_create" } });
    m.record({ kind: "tx_confirmed", txHash: "ab".repeat(32), detail: { op: "wallet_create" } });
    m.record({ kind: "tx_rejected_chain", txHash: "cd".repeat(32), reasons: ["script failed"] });
    const s = m.snapshot();
    expect(s.txsSubmitted).toBe(1);
    expect(s.txsConfirmed).toBe(1);
    expect(s.txsRejectedChain).toBe(1);
    expect(s.spendsSubmitted).toBe(0);
    expect(s.spendsConfirmed).toBe(0);
  });
});
