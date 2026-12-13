#!/usr/bin/env node
/** Consolidate the demo owner's fragmented single-asset UTXOs into one big
 *  single-asset UTXO, so the rt06 setupWallet seed pick (>= 15M, lovelace-only)
 *  stops failing. The owner's largest UTXO (8.4B) carries a second asset and
 *  can never serve as a seed; the usable value is fragmented across ~14M
 *  UTXOs. Run: node security/stress/consolidate-owner.mjs */
import { readFileSync } from "node:fs";
import { KoiosProvider, MeshTxBuilder, MeshWallet, awaitTransactionConfirmation } from "@meshsdk/core";
import { retryingFetcher, submitTxWithRetry } from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const provider = retryingFetcher(new KoiosProvider("preprod"));
const lovelaceOf = (u) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: OWNER_MN.split(/\s+/) } });
await wallet.init();
const ownerAddress = await wallet.getChangeAddress();

for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    const utxos = await provider.fetchAddressUTxOs(ownerAddress);
    const singles = utxos
      .filter((u) => u.output.amount.length === 1)
      .sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)));
    const big = singles.filter((u) => lovelaceOf(u) >= 15_000_000n);
    console.log(`owner: ${utxos.length} UTXOs, ${singles.length} single-asset, ${big.length} already >= 15M`);
    if (big.length >= 3) { console.log("enough big seeds already — nothing to do"); process.exit(0); }
    // Take the 12 largest single-asset UTXOs below 100M (leave the small ones alone).
    const picked = singles.filter((u) => lovelaceOf(u) < 100_000_000n).slice(0, 12);
    const total = picked.reduce((s, u) => s + lovelaceOf(u), 0n);
    console.log(`consolidating ${picked.length} UTXOs totalling ${total} lovelace`);
    const tx = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
      .txOut(ownerAddress, [{ unit: "lovelace", quantity: String(total - 2_000_000n) }])
      .changeAddress(ownerAddress)
      .selectUtxosFrom(picked)
      .complete();
    const signed = await wallet.signTx(tx, true);
    const hash = await submitTxWithRetry(provider, signed);
    await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
    console.log(`consolidated ${total - 2_000_000n} lovelace into one UTXO: ${hash}`);
    process.exit(0);
  } catch (e) {
    console.log(`attempt ${attempt} failed: ${(typeof e === "string" ? e : e.message ?? String(e)).slice(0, 250)}`);
    if (attempt < 3) await sleep(90_000);
  }
}
console.log("consolidation FAILED after 3 attempts");
process.exit(1);
