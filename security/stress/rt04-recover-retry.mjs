#!/usr/bin/env node
/**
 * RED TEAM 04 — recover retry (cleanup after the live run).
 *
 * The live script's recover step failed with BadInputsUTxO on a shared
 * owner input (parallel missions consume owner UTXOs). This script retries
 * the recovery with FRESH reads on every attempt (up to 5), using the
 * SMALLEST suitable collateral UTXO to decorrelate from other missions
 * that pick the largest. Verifies the wallet is empty afterwards.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { KoiosProvider, MeshWallet, resolvePaymentKeyHash, awaitTransactionConfirmation } from "@meshsdk/core";
import {
  buildRecoverTx,
  decodeSentinelDatum,
  loadBlueprint,
  retryingFetcher,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const LOG = `${ROOT}security/stress/rt04-log-2026-11-30.jsonl`;
const CONFIG_FILE = `${ROOT}security/stress/rt04-live-config.json`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const { config, policy: rawPolicy } = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
const policy = { ...rawPolicy, maxTxLovelace: BigInt(rawPolicy.maxTxLovelace), maxWindowSpending: BigInt(rawPolicy.maxWindowSpending) };

const ownerWallet = new MeshWallet({
  networkId: 0, fetcher: provider, submitter: provider,
  key: { type: "mnemonic", words: OWNER_MN.split(/\s+/) },
});
await ownerWallet.init();
const ownerAddress = await ownerWallet.getChangeAddress();

const lovelaceOf = (u) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
function pickSmallestUtxo(utxos, min, label) {
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min)
    .sort((a, b) => Number(lovelaceOf(a) - lovelaceOf(b)));
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min}`);
  return c[0];
}
async function readState() {
  const utxos = await provider.fetchAddressUTxOs(config.sentinelAddress);
  let st = null; const walletUtxos = [];
  for (const u of utxos) {
    if (!u.output.plutusData) continue;
    const d = decodeSentinelDatum(u.output.plutusData);
    if (d.kind === "SpendState") st = { utxo: u, state: d.state };
    else walletUtxos.push(u);
  }
  if (!st) throw new Error("state UTXO not found");
  return { ...st, walletUtxos };
}

let recovered = null; let lastErr = null;
for (let attempt = 1; attempt <= 5 && !recovered; attempt++) {
  try {
    const snap = await readState();
    if (snap.walletUtxos.length === 0) { recovered = 0n; break; }
    const ownerUtxos = await provider.fetchAddressUTxOs(ownerAddress);
    const collateral = pickSmallestUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex, recoveredLovelace } = await buildRecoverTx(
      { config, blueprint, policy, walletUtxos: snap.walletUtxos, collateralUtxo: collateral, ownerUtxos, ownerAddress },
      { fetcher: provider },
    );
    const signed = await ownerWallet.signTx(txHex, true);
    const hash = await submitTxWithRetry(provider, signed);
    await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
    recovered = recoveredLovelace;
    console.log(`recover attempt ${attempt}: CONFIRMED ${hash} recovered ${recoveredLovelace}`);
  } catch (e) {
    lastErr = e;
    const text = typeof e === "string" ? e : JSON.stringify(e) ?? (e?.message ?? "");
    console.log(`recover attempt ${attempt} failed: ${text.slice(0, 200)}`);
    if (attempt < 5) await sleep(8000);
  }
}
const after = await readState();
const verdict = recovered !== null && after.walletUtxos.length === 0 ? "PASS" : "FAIL";
appendFileSync(LOG, JSON.stringify({
  ts: new Date().toISOString(),
  scenario: "LIVE cleanup recover (retry)",
  expected: "remaining funds return to owner; state UTXO (2 tADA) remains",
  actual: recovered !== null
    ? `recovered ${recovered} lovelace; final nonce ${after.state.nonce}, wallet UTXOs ${after.walletUtxos.length}`
    : `recover never landed after 5 attempts; last error: ${(typeof lastErr === "string" ? lastErr : JSON.stringify(lastErr) ?? lastErr?.message ?? "").slice(0, 200)}; wallet UTXOs ${after.walletUtxos.length}`,
  evidence: { recoveredLovelace: recovered?.toString() ?? null, nonce: after.state.nonce, walletUtxosLeft: after.walletUtxos.length },
  verdict,
}) + "\n");
console.log(`[${verdict}] recover ${recovered} lovelace; wallet UTXOs left ${after.walletUtxos.length}; nonce ${after.state.nonce}`);
process.exit(verdict === "PASS" ? 0 : 1);
