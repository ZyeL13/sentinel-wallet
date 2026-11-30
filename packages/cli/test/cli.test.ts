import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, saveConfig, type CliConfig } from "../src/config.js";
import { parseCommand } from "../src/cli.js";
import { formatStatus, type WalletStatus } from "../src/status.js";
import { OWNER, samplePolicy } from "../../sdk/test/fixtures.js";

function sampleConfig(): CliConfig {
  return {
    network: "Preprod",
    sentinelAddress: "addr_test1qz...",
    policyAddress: "addr_test1qx...",
    policyNft: { policyId: "ff".repeat(28), assetNameHex: "53454e54494e454c" },
    provider: "koios",
    monitorLogPath: "/tmp/sentinel-events.jsonl",
  };
}

describe("CLI config", () => {
  it("round-trips through a 0600 file and returns null when absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-cli-"));
    const path = join(dir, "config.json");
    expect(loadConfig(path)).toBeNull();
    saveConfig(sampleConfig(), path);
    const loaded = loadConfig(path);
    expect(loaded?.sentinelAddress).toBe("addr_test1qz...");
    expect(loaded?.provider).toBe("koios");
  });

  it("returns null when required fields are missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinel-cli-"));
    const path = join(dir, "config.json");
    saveConfig({ ...sampleConfig(), sentinelAddress: "" }, path);
    expect(loadConfig(path)).toBeNull();
  });
});

describe("parseCommand", () => {
  it("treats a flag after a one-word command as a flag, not a subcommand", () => {
    expect(parseCommand(["freeze", "--yes"])).toEqual({ command: "freeze", rest: ["--yes"] });
    expect(parseCommand(["unfreeze", "--yes"])).toEqual({ command: "unfreeze", rest: ["--yes"] });
    expect(parseCommand(["recover", "--yes"])).toEqual({ command: "recover", rest: ["--yes"] });
  });

  it("keeps real two-word commands and passes their flags through", () => {
    expect(parseCommand(["wallet", "status"])).toEqual({ command: "wallet status", rest: [] });
    expect(parseCommand(["agent", "spend", "--to", "addr", "--amount", "1000"])).toEqual({
      command: "agent spend",
      rest: ["--to", "addr", "--amount", "1000"],
    });
    expect(parseCommand(["policy", "update", "--revoke"])).toEqual({
      command: "policy update",
      rest: ["--revoke"],
    });
    expect(parseCommand(["init", "--sentinel-address", "addr"])).toEqual({
      command: "init",
      rest: ["--sentinel-address", "addr"],
    });
  });
});

describe("formatStatus", () => {
  it("prints funds, state and policy, and fail-closed policy lines", () => {
    const ok: WalletStatus = {
      sentinelAddress: "addr_test1qz...",
      walletLovelace: 10_000_000n,
      walletUtxoCount: 2,
      state: {
        ownerPkh: OWNER,
        lastSpendMs: 0,
        windowStartMs: 1_764_000_000_000,
        windowSpend: 1_000_000n,
        nonce: 3,
        frozen: false,
      },
      stateFound: true,
      policy: samplePolicy,
      policyFound: true,
      policyNftPresent: true,
    };
    const text = formatStatus(ok);
    expect(text).toMatch(/10_000_000|10000000/);
    expect(text).toMatch(/nonce=3/);
    expect(text).toMatch(/Policy: v1/);

    const missing: WalletStatus = { ...ok, state: null, stateFound: false, policy: null, policyFound: false, policyNftPresent: false };
    expect(formatStatus(missing)).toMatch(/NOT FOUND/);
  });
});
