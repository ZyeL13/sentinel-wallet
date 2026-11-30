/**
 * Sentinel CLI — provider + read-only chain queries.
 *
 * Default provider is Koios Preprod (keyless reads). Blockfrost Preprod
 * (free key) is the drop-in upgrade. Both implement Mesh IFetcher, so the
 * read code is provider-agnostic. No signing happens in this module.
 */
import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";
import type { IFetcher, ISubmitter } from "@meshsdk/core";
import { decodePolicyDatum, decodeSentinelDatum, retryingFetcher } from "@sentinel-wallet/sdk";
import type { PolicyDatum, SpendState } from "@sentinel-wallet/sdk";
import type { CliConfig } from "./config.js";
import { resolveBlockfrostKey } from "./config.js";

export function makeProvider(config: CliConfig): IFetcher & ISubmitter {
  if (config.provider === "blockfrost") {
    const key = resolveBlockfrostKey(config);
    if (!key) {
      throw new Error(
        "Blockfrost provider selected but no key found: set BLOCKFROST_PREPROD_KEY or provider=koios",
      );
    }
    // Reads are wrapped: the provider intermittently returns empty UTXO
    // sets / throws for a few minutes (observed live 2026-11-30).
    return retryingFetcher(new BlockfrostProvider(key));
  }
  return retryingFetcher(new KoiosProvider("preprod"));
}

export interface WalletStatus {
  sentinelAddress: string;
  /** Total lovelace across wallet-funds UTXOs at the sentinel address. */
  walletLovelace: bigint;
  walletUtxoCount: number;
  state: SpendState | null;
  stateFound: boolean;
  policy: PolicyDatum | null;
  policyFound: boolean;
  policyNftPresent: boolean;
}

function lovelaceOf(utxo: { output: { amount: Array<{ unit: string; quantity: string }> } }): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : 0n;
}

function datumCborOf(utxo: {
  output: { plutusData?: string; dataHash?: string };
}): string | null {
  // Mesh UTxO: inline datum arrives as output.plutusData (CBOR hex).
  return utxo.output.plutusData ?? null;
}

/**
 * Read the live wallet status. Throws a plain Error (no stack, no secrets)
 * when the provider is unreachable or the chain data is malformed — the CLI
 * prints the message and exits non-zero; it never proceeds on stale data.
 */
export async function readWalletStatus(
  provider: IFetcher,
  config: CliConfig,
): Promise<WalletStatus> {
  let walletUtxos;
  let policyUtxos;
  try {
    walletUtxos = await provider.fetchAddressUTxOs(config.sentinelAddress);
    policyUtxos = await provider.fetchAddressUTxOs(config.policyAddress);
  } catch (e) {
    throw new Error(`provider read failed (${config.provider}): ${(e as Error).message}`);
  }

  const status: WalletStatus = {
    sentinelAddress: config.sentinelAddress,
    walletLovelace: 0n,
    walletUtxoCount: 0,
    state: null,
    stateFound: false,
    policy: null,
    policyFound: false,
    policyNftPresent: false,
  };

  for (const utxo of walletUtxos) {
    const cbor = datumCborOf(utxo);
    if (!cbor) continue;
    let decoded;
    try {
      decoded = decodeSentinelDatum(cbor);
    } catch {
      continue; // Not a Sentinel datum (e.g. change without datum) — ignore.
    }
    if (decoded.kind === "WalletFunds") {
      status.walletLovelace += lovelaceOf(utxo);
      status.walletUtxoCount += 1;
    } else {
      status.state = decoded.state;
      status.stateFound = true;
    }
  }

  const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
  for (const utxo of policyUtxos) {
    const hasNft = utxo.output.amount.some((a) => a.unit === nftUnit && BigInt(a.quantity) === 1n);
    if (!hasNft) continue;
    status.policyNftPresent = true;
    const cbor = datumCborOf(utxo);
    if (!cbor) continue;
    try {
      status.policy = decodePolicyDatum(cbor);
      status.policyFound = true;
    } catch {
      // NFT present but datum malformed — policyFound stays false (fail-closed).
    }
    break;
  }

  return status;
}

export function formatStatus(s: WalletStatus): string {
  const lines: string[] = [
    `Sentinel address: ${s.sentinelAddress}`,
    `Wallet funds: ${s.walletLovelace} lovelace across ${s.walletUtxoCount} UTXO(s)`,
    s.stateFound
      ? `State: nonce=${s.state!.nonce} frozen=${s.state!.frozen} window_spend=${s.state!.windowSpend} lovelace last_spend_ms=${s.state!.lastSpendMs}`
      : `State: NOT FOUND (wallet not initialised or state UTXO spent)`,
    s.policyFound
      ? `Policy: v${s.policy!.policyVersion} agent=${s.policy!.agentPkh.slice(0, 12)}… max_tx=${s.policy!.maxTxLovelace} max_window=${s.policy!.maxWindowSpending} expiry_ms=${s.policy!.agentExpiryMs} destinations=${s.policy!.allowedDestinations.length}`
      : `Policy: ${s.policyNftPresent ? "NFT present but datum unreadable — FAIL CLOSED" : "NOT FOUND"}`,
  ];
  return lines.join("\n");
}
