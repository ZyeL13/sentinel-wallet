/**
 * Sentinel CLI — transaction helpers (signing + submission).
 *
 * Mnemonics come ONLY from the environment (SENTINEL_OWNER_MNEMONIC /
 * SENTINEL_AGENT_MNEMONIC). They are never printed, logged, or written to
 * disk. Every sensitive operation builds the transaction, prints a preview,
 * and submits ONLY when the user passes --yes. Without --yes the command is
 * a dry run: it builds and shows the tx, then exits without signing.
 */
import { MeshWallet, resolvePaymentKeyHash, resolveTxHash } from "@meshsdk/core";
import type { IFetcher, ISubmitter, UTxO } from "@meshsdk/core";
import { decodePolicyDatum, decodeSentinelDatum } from "@sentinel-wallet/sdk";
import type { PolicyDatum, SpendState } from "@sentinel-wallet/sdk";
import type { CliConfig } from "./config.js";

export interface Signer {
  wallet: MeshWallet;
  address: string;
  pkh: string;
}

export function mnemonicFromEnv(envVar: string): string[] {
  const raw = process.env[envVar];
  if (!raw) {
    throw new Error(
      `${envVar} is not set — export it in this shell only (never commit it). ` +
        `The CLI reads it once to sign and never prints it.`,
    );
  }
  const words = raw.trim().split(/\s+/);
  if (words.length !== 12 && words.length !== 15 && words.length !== 24) {
    throw new Error(`${envVar} does not look like a 12/15/24-word mnemonic`);
  }
  return words;
}

export async function loadSigner(envVar: string, provider: IFetcher): Promise<Signer> {
  const words = mnemonicFromEnv(envVar);
  const wallet = new MeshWallet({
    networkId: 0, // Preprod testnet
    fetcher: provider,
    submitter: provider as never,
    key: { type: "mnemonic", words: words as never },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, pkh: resolvePaymentKeyHash(address) };
}

export async function fetchUtxos(provider: IFetcher, address: string): Promise<UTxO[]> {
  try {
    return await provider.fetchAddressUTxOs(address);
  } catch (e) {
    throw new Error(`failed to fetch UTXOs for ${address}: ${(e as Error).message}`);
  }
}

export function lovelaceOf(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : 0n;
}

/** Largest ADA-only UTXO with at least `minLovelace` (for seed/collateral). */
export function pickUtxo(utxos: UTxO[], minLovelace: bigint, label: string): UTxO {
  const candidates = utxos
    .filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= minLovelace)
    .sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)));
  if (candidates.length === 0) {
    throw new Error(
      `no suitable ${label} UTXO: need an ADA-only UTXO with >= ${minLovelace} lovelace`,
    );
  }
  return candidates[0];
}

export interface PolicyUtxoFound {
  utxo: UTxO;
  policy: PolicyDatum;
}

export async function findPolicyUtxo(provider: IFetcher, config: CliConfig): Promise<PolicyUtxoFound> {
  const utxos = await fetchUtxos(provider, config.policyAddress);
  const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
  for (const utxo of utxos) {
    const hasNft = utxo.output.amount.some((a) => a.unit === nftUnit && BigInt(a.quantity) === 1n);
    if (!hasNft) continue;
    const cbor = utxo.output.plutusData ?? null;
    if (!cbor) throw new Error("policy NFT UTXO has no inline datum — cannot read policy");
    return { utxo, policy: decodePolicyDatum(cbor) };
  }
  throw new Error("policy NFT UTXO not found at the policy address — is the wallet initialised?");
}

export interface SentinelUtxos {
  walletUtxos: UTxO[];
  stateUtxo: UTxO;
  state: SpendState;
}

export async function findSentinelUtxos(provider: IFetcher, config: CliConfig): Promise<SentinelUtxos> {
  const utxos = await fetchUtxos(provider, config.sentinelAddress);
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
  if (!stateUtxo || !state) throw new Error("spending-state UTXO not found at the sentinel address");
  return { walletUtxos, stateUtxo, state };
}

export function txHashOf(txHex: string): string {
  try {
    return resolveTxHash(txHex);
  } catch {
    return `${txHex.slice(0, 16)}…`;
  }
}

/**
 * Print the preview, then — only with --yes — sign and submit.
 * Returns the submitted tx hash, or null when this was a dry run.
 */
export async function previewAndSubmit(
  signer: Signer,
  provider: IFetcher & ISubmitter,
  txHex: string,
  summaryLines: string[],
  yes: boolean,
): Promise<string | null> {
  const hash = txHashOf(txHex);
  console.log("— transaction preview —");
  for (const line of summaryLines) console.log(`  ${line}`);
  console.log(`  tx hash: ${hash}`);
  console.log(`  tx bytes: ${txHex.length / 2}`);
  if (!yes) {
    console.log("dry run — NOT signed, NOT submitted. Re-run with --yes to submit.");
    return null;
  }
  const signed = await signer.wallet.signTx(txHex, true);
  const submitted = await provider.submitTx(signed);
  console.log(`submitted: ${submitted}`);
  console.log(`explorer: https://preprod.cardanoscan.io/transaction/${submitted}`);
  return submitted;
}
