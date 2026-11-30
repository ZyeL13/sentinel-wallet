/**
 * Sentinel Wallet — live chain reads for the LangChain integration.
 *
 * Mirrors examples/autonomous-agent/demo-lib.mjs (same logic, typed):
 * the Policy UTXO is found by the Policy NFT unit at the owner address,
 * the sentinel address holds WalletFunds UTXOs + exactly one SpendState
 * UTXO, distinguished by their inline datum.
 */
import type { UTxO } from "@meshsdk/core";
import type { KoiosProvider } from "@meshsdk/core";
import { decodePolicyDatum, decodeSentinelDatum } from "@sentinel-wallet/sdk";
import type { PolicyDatum, SentinelConfig, SpendState } from "@sentinel-wallet/sdk";

export function lovelaceOf(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : 0n;
}

export function pickUtxo(utxos: UTxO[], minLovelace: bigint, label: string): UTxO {
  const candidates = utxos
    .filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= minLovelace)
    .sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)));
  if (candidates.length === 0) {
    throw new Error(`no suitable ${label} UTXO: need ADA-only >= ${minLovelace} lovelace`);
  }
  return candidates[0];
}

/**
 * Pick the WalletFunds UTXO to spend from: the largest one by lovelace.
 * The validator consumes exactly one funds UTXO per spend, so taking
 * walletUtxos[0] (provider list order, oldest first) fails a spend that
 * a larger UTXO in the same wallet would cover — hit live 2026-11-30
 * (31 tADA spend, 100 tADA UTXO present, [0] was a small change UTXO).
 */
export function largestWalletUtxo(walletUtxos: UTxO[]): UTxO | null {
  let best: UTxO | null = null;
  let bestLovelace = -1n;
  for (const utxo of walletUtxos) {
    const lovelace = lovelaceOf(utxo);
    if (lovelace > bestLovelace) {
      best = utxo;
      bestLovelace = lovelace;
    }
  }
  return best;
}

export async function findPolicyUtxo(
  provider: KoiosProvider,
  config: SentinelConfig,
): Promise<{ utxo: UTxO; policy: PolicyDatum }> {
  const utxos = await provider.fetchAddressUTxOs(config.policyAddress);
  const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
  for (const utxo of utxos) {
    const hasNft = utxo.output.amount.some(
      (a) => a.unit === nftUnit && BigInt(a.quantity) === 1n,
    );
    if (!hasNft) continue;
    const cbor = utxo.output.plutusData ?? null;
    if (!cbor) throw new Error("policy NFT UTXO has no inline datum");
    return { utxo, policy: decodePolicyDatum(cbor) };
  }
  throw new Error("policy NFT UTXO not found");
}

export interface LiveWallet {
  walletUtxos: UTxO[];
  stateUtxo: UTxO;
  state: SpendState;
}

export async function findSentinelUtxos(
  provider: KoiosProvider,
  config: SentinelConfig,
): Promise<LiveWallet> {
  const utxos = await provider.fetchAddressUTxOs(config.sentinelAddress);
  const walletUtxos: UTxO[] = [];
  let stateUtxo: UTxO | null = null;
  let state: SpendState | null = null;
  for (const utxo of utxos) {
    const cbor = utxo.output.plutusData ?? null;
    if (!cbor) continue;
    let decoded;
    try {
      decoded = decodeSentinelDatum(cbor);
    } catch {
      continue;
    }
    if (decoded.kind === "WalletFunds") walletUtxos.push(utxo);
    else {
      stateUtxo = utxo;
      state = decoded.state;
    }
  }
  if (!stateUtxo || !state) throw new Error("spending-state UTXO not found");
  return { walletUtxos, stateUtxo, state };
}

/** Policy + state + refs for one spend, read fresh from the chain. */
export async function readLiveSpendContext(
  provider: KoiosProvider,
  config: SentinelConfig,
): Promise<{ policy: PolicyDatum; policyUtxo: UTxO } & LiveWallet> {
  const { utxo: policyUtxo, policy } = await findPolicyUtxo(provider, config);
  const live = await findSentinelUtxos(provider, config);
  return { policy, policyUtxo, ...live };
}
