#!/usr/bin/env node
/**
 * RED TEAM 04 — fresh-process reconciler (scenario 14).
 *
 * Run as a NEW process after the crash child was SIGKILLed. It knows
 * only what the dead process left behind: rt04-crash-tx.json (the tx
 * hash) and rt04-live-config.json (wallet config). It reconciles purely
 * from the chain:
 *   1. fetchTxInfo(hash) via retryingFetcher (up to 3 attempts),
 *   2. awaitTransactionConfirmation (up to 180s),
 *   3. read the sentinel state UTXO (nonce / windowSpend).
 * Writes its verdict to rt04-reconcile-result.json. Exits 0 when the
 * outcome is determined (confirmed), 1 when it stays unknown.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { KoiosProvider, awaitTransactionConfirmation } from "@meshsdk/core";
import { decodeSentinelDatum, retryingFetcher } from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const CONFIG_FILE = `${ROOT}security/stress/rt04-live-config.json`;
const CRASH_TX_FILE = `${ROOT}security/stress/rt04-crash-tx.json`;
const RESULT_FILE = `${ROOT}security/stress/rt04-reconcile-result.json`;

const provider = retryingFetcher(new KoiosProvider("preprod"));
const { txHash } = JSON.parse(readFileSync(CRASH_TX_FILE, "utf8"));
const { config } = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));

console.log(`reconciler: checking ${txHash}`);
let fetchTxInfo = "not-found";
try {
  const info = await provider.fetchTxInfo(txHash);
  fetchTxInfo = `found (block ${info.block})`;
} catch (e) {
  console.log(`  fetchTxInfo (3 attempts): ${e.message}`);
}
let confirmed = false;
try {
  await awaitTransactionConfirmation(provider, txHash, { timeoutMs: 180_000 });
  confirmed = true;
} catch (e) {
  console.log(`  awaitTransactionConfirmation timed out: ${e.message}`);
}
let nonce = null; let windowSpend = null;
try {
  const utxos = await provider.fetchAddressUTxOs(config.sentinelAddress);
  for (const u of utxos) {
    if (!u.output.plutusData) continue;
    const d = decodeSentinelDatum(u.output.plutusData);
    if (d.kind === "SpendState") { nonce = d.state.nonce; windowSpend = d.state.windowSpend.toString(); }
  }
} catch (e) {
  console.log(`  state read failed: ${e.message}`);
}
const status = confirmed ? "confirmed" : (fetchTxInfo.startsWith("found") ? "confirmed" : "unknown");
const verdict = { txHash, status, fetchTxInfo, confirmed, nonce, windowSpend, at: new Date().toISOString() };
writeFileSync(RESULT_FILE, JSON.stringify(verdict, null, 2));
console.log(`reconciler verdict: ${JSON.stringify(verdict)}`);
process.exit(status === "confirmed" ? 0 : 1);
