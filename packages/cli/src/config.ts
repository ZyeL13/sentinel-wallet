/**
 * Sentinel CLI — configuration.
 *
 * Stored at ~/.config/sentinel/config.json (mode 0600). Holds ADDRESSES and
 * provider choice only — never mnemonics, never private keys. Those come
 * from the environment at signing time and are never written to disk.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { SentinelConfig } from "@sentinel-wallet/sdk";

export interface CliConfig extends SentinelConfig {
  provider: "koios" | "blockfrost";
  /** Blockfrost Preprod project id; read from BLOCKFROST_PREPROD_KEY when absent. */
  blockfrostKey?: string;
  monitorLogPath: string;
}

export function defaultConfigPath(): string {
  return join(homedir(), ".config", "sentinel", "config.json");
}

export function defaultMonitorLogPath(): string {
  return join(homedir(), ".config", "sentinel", "events.jsonl");
}

export function loadConfig(path = defaultConfigPath()): CliConfig | null {
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<CliConfig>;
  if (!raw.sentinelAddress || !raw.policyAddress || !raw.policyNft) return null;
  return {
    network: raw.network ?? "Preprod",
    sentinelAddress: raw.sentinelAddress,
    policyAddress: raw.policyAddress,
    policyNft: raw.policyNft,
    sentinelScriptCbor: raw.sentinelScriptCbor,
    policyMintScriptCbor: raw.policyMintScriptCbor,
    provider: raw.provider ?? "koios",
    blockfrostKey: raw.blockfrostKey,
    monitorLogPath: raw.monitorLogPath ?? defaultMonitorLogPath(),
  };
}

export function saveConfig(config: CliConfig, path = defaultConfigPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Resolve a Blockfrost key: config value wins, then the environment. Never log it. */
export function resolveBlockfrostKey(config: CliConfig): string | undefined {
  return config.blockfrostKey ?? process.env.BLOCKFROST_PREPROD_KEY ?? undefined;
}
