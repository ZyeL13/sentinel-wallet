#!/usr/bin/env node
/** Recover stranded funds from all orphaned RT-02 / diagnostic wallets.
 *  Owner-signed recovery (owner_recover branch — needs no agent key, so the
 *  diagnostic wallets with lost fresh agent keys are recoverable).
 *  3 attempts per wallet with a fresh owner-UTXO fetch each time (the
 *  proved stale-collateral mechanism). Logs to stdout + recovery log file. */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { KoiosProvider, MeshWallet, resolvePaymentKeyHash, awaitTransactionConfirmation } from "@meshsdk/core";
import { buildRecoverTx, decodePolicyDatum, decodeSentinelDatum, loadBlueprint, retryingFetcher, sentinelScript, submitTxWithRetry } from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const LOG = `${ROOT}security/stress/recovery-log-2026-11-30.txt`;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shortErr = (e) => (typeof e === "string" ? e : ((e instanceof Error ? e.message : String(e)) || "")).replace(/\s+/g, " ").slice(0, 300);
const lovelaceOf = (u) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  appendFileSync(LOG, line + "\n");
}
writeFileSync(LOG, `orphan recovery — ${new Date().toISOString()}\n`);

async function loadWallet(mnemonic) {
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: mnemonic.split(/\s+/) } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, pkh: resolvePaymentKeyHash(address) };
}
const owner = await loadWallet(OWNER_MN);
function pickUtxo(utxos, min) {
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min).sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)));
  if (!c.length) throw new Error(`no UTXO >= ${min}`);
  return c[0];
}
async function policyIdFor(sentinelAddress) {
  const utxos = await provider.fetchAddressUTxOs(owner.address);
  const candidates = new Set();
  for (const u of utxos) for (const a of u.output.amount) if (a.unit.endsWith("53454e54494e454c")) candidates.add(a.unit.slice(0, -16));
  for (const pid of candidates) {
    try { const { address } = sentinelScript(blueprint, pid, "53454e54494e454c"); if (address === sentinelAddress) return pid; } catch {}
  }
  return null;
}
async function readState(sentinelAddress, policyId) {
  const utxos = await provider.fetchAddressUTxOs(sentinelAddress);
  const states = [], walletUtxos = [];
  for (const u of utxos) {
    if (!u.output.plutusData) continue;
    const d = decodeSentinelDatum(u.output.plutusData);
    if (d.kind === "SpendState") states.push({ utxo: u, state: d.state }); else walletUtxos.push(u);
  }
  const policyUtxos = await provider.fetchAddressUTxOs(owner.address);
  const nftUnit = `${policyId}53454e54494e454c`;
  const pUtxo = policyUtxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit));
  return { states, state: states[0]?.state, utxo: states[0]?.utxo, walletUtxos, policyUtxo: pUtxo, policy: pUtxo ? decodePolicyDatum(pUtxo.output.plutusData) : null };
}

const wallets = [
  ["run1-A", "addr_test1wpp67ldq026699s0xdewvxg9v5kwea50ah30z780egp34kczvu4zc"],
  ["run2-A", "addr_test1wzrlfn03ufy5pnrfjj0m4ypfr6axwmhwesjltr5lr8ur67q94xge2"],
  ["launch4-C", "addr_test1wpmway04p8g79jr5c42vj5sh7dsht2v6cylgqwej8jq232qd4xmfp"],
  ["launch4-D", "addr_test1wpl24mt23hz8c5az7vtx0g7tlvlzgf2w4mk4x5qk6vzwq5c4keqtc"],
  ["diag1", "addr_test1wpq3kdur0y5jdrk5muv63f2flzl4h25dfl24w3qspsy2xcg4dhjz5"],
  ["diag2", "addr_test1wqfwz4g6lm3403hrtyvk8lcgx359nnt8637kstuc7deglesfnesty"],
  ["s1run2-A (expect empty)", "addr_test1wrhhftn7fh4h9mg9dwtvd8jwfx4rl6lz68jgwv3fx9u7ugc5ayz5y"],
];
let recoveredTotal = 0n;
for (const [label, sentinel] of wallets) {
  try {
    const pid = await policyIdFor(sentinel);
    if (!pid) { log(`${label}: policyId NOT FOUND — skipping`); continue; }
    const config = { network: "Preprod", sentinelAddress: sentinel, policyAddress: owner.address, policyNft: { policyId: pid, assetNameHex: "53454e54494e454c" } };
    let snap = await readState(sentinel, pid);
    const fundsBefore = snap.walletUtxos.reduce((s, u) => s + lovelaceOf(u), 0n);
    log(`${label}: policyId ${pid.slice(0, 12)}… funds ${fundsBefore} in ${snap.walletUtxos.length} UTXO(s), state nonce ${snap.state?.nonce ?? "?"}`);
    if (fundsBefore === 0n) { log(`${label}: already empty — nothing to recover`); continue; }
    let done = false;
    for (let attempt = 1; attempt <= 3 && !done; attempt++) {
      try {
        snap = await readState(sentinel, pid);
        const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
        const collateral = pickUtxo(ownerUtxos, 5_000_000n);
        const { txHex, recoveredLovelace } = await buildRecoverTx(
          { config, blueprint, policy: snap.policy, walletUtxos: snap.walletUtxos, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
          { fetcher: provider },
        );
        const signed = await owner.wallet.signTx(txHex, true);
        const hash = await submitTxWithRetry(provider, signed);
        await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
        const after = await readState(sentinel, pid);
        const fundsAfter = after.walletUtxos.reduce((s, u) => s + lovelaceOf(u), 0n);
        log(`${label}: RECOVERED ${recoveredLovelace} (tx ${hash}); funds after ${fundsAfter}`);
        recoveredTotal += BigInt(recoveredLovelace);
        done = fundsAfter === 0n;
        if (!done) log(`${label}: WARNING — funds remain after recovery (${fundsAfter})`);
      } catch (e) {
        log(`${label}: recovery attempt ${attempt} failed: ${shortErr(e)}`);
        if (attempt < 3) await sleep(90_000);
      }
    }
    if (!done) log(`${label}: FAILED after 3 attempts — funds remain, recover manually`);
  } catch (e) {
    log(`${label}: ERROR: ${shortErr(e)}`);
  }
}
log(`TOTAL RECOVERED: ${recoveredTotal} lovelace`);
