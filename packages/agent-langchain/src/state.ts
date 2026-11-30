/**
 * Sentinel Wallet — local demo state for the LangChain runner.
 *
 * The state file lives at packages/agent-langchain/.demo-state.json and
 * holds ONLY public chain data (addresses, policy id, tx hashes). It
 * NEVER holds mnemonics or keys — those come from the environment at
 * runtime. The file is gitignored (see root .gitignore).
 */
import { readFileSync, writeFileSync } from "node:fs";
import type { SentinelConfig } from "@sentinel-wallet/sdk";

export interface DemoState {
  network: "Preprod";
  config: SentinelConfig;
  ownerAddress: string;
  agentAddress: string;
  setupTxHash: string;
  fundTxHash: string;
  agentFundTxHash: string;
  createdAtMs: number;
}

export function loadState(path: string): DemoState {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as DemoState;
  } catch {
    throw new Error(
      `no demo state at ${path} — run "setup" first (creates a fresh wallet on Preprod)`,
    );
  }
}

export function saveState(path: string, state: DemoState): void {
  writeFileSync(path, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
}
