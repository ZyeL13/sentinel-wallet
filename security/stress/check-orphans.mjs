#!/usr/bin/env node
/** One-off check: resolve the interrupted RT-02 run's unknown txs and read
 *  both orphaned wallet-A states (run 1: setup e0b45afd…; run 2: sentinel
 *  addr_test1wzrlfn03ufy5pnrfjj0m4ypfr6axwmhwesjltr5lr8ur67q94xge2).
 *  Read-only except nothing is submitted. Run: node security/stress/check-orphans.mjs */
import { readFileSync } from "node:fs";
import { KoiosProvider, MeshWallet, resolvePaymentKeyHash } from "@meshsdk/core";
import { decodeSentinelDatum, loadBlueprint, retryingFetcher, sentinelScript } from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);

const owner = new MeshWallet({
  networkId: 0, fetcher: provider, submitter: provider,
  key: { type: "mnemonic", words: OWNER_MN.split(/\s+/) },
});
await owner.init();
const ownerAddress = await owner.getChangeAddress();
const ownerPkh = resolvePaymentKeyHash(ownerAddress);

function lovelaceOf(u) {
  return BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}
async function onChain(hash) {
  try { return !!(await provider.fetchTxInfo(hash)); } catch { return false; }
}
async function readWalletState(sentinelAddress) {
  const utxos = await provider.fetchAddressUTxOs(sentinelAddress);
  const states = [];
  let funds = 0n;
  let fundsCount = 0;
  for (const u of utxos) {
    if (!u.output.plutusData) { funds += lovelaceOf(u); fundsCount++; continue; }
    const d = decodeSentinelDatum(u.output.plutusData);
    if (d.kind === "SpendState") states.push(d.state);
    else { funds += lovelaceOf(u); fundsCount++; }
  }
  return { states, funds: funds.toString(), fundsCount, totalUtxos: utxos.length };
}
async function sentinelFromSetupTx(setupHash) {
  const info = await provider.fetchTxInfo(setupHash);
  const outs = info?.outputs ?? info?.output ?? [];
  // Script addresses on Preprod start with addr_test1w; key addresses with addr_test1q.
  const scriptOut = outs.find((o) => typeof o.address === "string" && o.address.startsWith("addr_test1w"));
  return scriptOut?.address ?? null;
}
// PolicyId recovery: find the SENTINEL NFT at the owner address whose
// derived script address matches the sentinel address.
async function policyIdFor(sentinelAddress) {
  const utxos = await provider.fetchAddressUTxOs(ownerAddress);
  const candidates = new Set();
  for (const u of utxos) {
    for (const a of u.output.amount) {
      if (a.unit.endsWith("53454e54494e454c")) candidates.add(a.unit.slice(0, -16));
    }
  }
  for (const pid of candidates) {
    try {
      const { address } = sentinelScript(blueprint, pid, "53454e54494e454c");
      if (address === sentinelAddress) return pid;
    } catch {}
  }
  return null;
}

const out = {};
// 1. The two unresolved N=10 submissions.
out.unresolvedN10 = {};
for (const h of [
  "46a137f491f456844b645f8cf9fbf104d466fd0352f774a2ed46c2340165421f",
  "88311a3cf440da347938bb6922d2599f246bbaa308e02d404487a6e02c0c093a",
]) out.unresolvedN10[h] = await onChain(h);
out.n2winner = await onChain("21635b174cce1655e3f450aa066a125e4a2034d5c5388cde0abe0e5e1383bc0b");
// 2. Run-2 wallet A.
const a2 = "addr_test1wzrlfn03ufy5pnrfjj0m4ypfr6axwmhwesjltr5lr8ur67q94xge2";
out.run2walletA = { sentinel: a2, ...(await readWalletState(a2)), policyId: await policyIdFor(a2) };
// 3. Run-1 wallet A (setup tx e0b45afd…).
const a1 = await sentinelFromSetupTx("e0b45afd905d6fff0d7c1dbcdf7e223bff69437bc449009bd7fbc46ef1a663db");
out.run1walletA = { sentinel: a1, ...(a1 ? await readWalletState(a1) : {}), policyId: a1 ? await policyIdFor(a1) : null };
console.log(JSON.stringify(out, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
