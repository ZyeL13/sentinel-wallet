#!/usr/bin/env node
/** Decisive collateral test on run-2 wallet A (funded 98 tADA, demo agent
 *  key available). Builds ONE 1 tADA agent spend, decodes the tx body
 *  (regular inputs, collateral inputs, totalCollateral, fee, overlap),
 *  then SUBMITS and records the ledger verdict.
 *  Hypothesis: Mesh's selectUtxosFrom consumes the picked collateral UTXO
 *  as a regular fee input, leaving the collateral input double-used, and
 *  the ledger rejects with InsufficientCollateral. */
import { readFileSync } from "node:fs";
import cborPkg from "cbor";
const { decodeFirstSync } = cborPkg;
import {
  KoiosProvider, MeshWallet, resolvePaymentKeyHash,
} from "@meshsdk/core";
import {
  buildAgentSpendTx, decodePolicyDatum, decodeSentinelDatum,
  loadBlueprint, retryingFetcher, submitTxWithRetry,
} from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(`${ROOT}.demo-keys/agent.mnemonic`, "utf8").trim();
const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const shortErr = (e) => (typeof e === "string" ? e : ((e instanceof Error ? e.message : String(e)) || "")).replace(/\s+/g, " ").slice(0, 400);
const lovelaceOf = (u) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
async function loadWallet(mnemonic) {
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: mnemonic.split(/\s+/) } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, pkh: resolvePaymentKeyHash(address) };
}
const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);
const config = { network: "Preprod", sentinelAddress: "addr_test1wzrlfn03ufy5pnrfjj0m4ypfr6axwmhwesjltr5lr8ur67q94xge2", policyAddress: owner.address, policyNft: { policyId: "f073d2fe896b0670118eea4ac8a7aa6e24927fd6cdf73c95556c9086", assetNameHex: "53454e54494e454c" } };
// --- read state ---
const wutxos = await provider.fetchAddressUTxOs(config.sentinelAddress);
const states = [], funds = [];
for (const u of wutxos) {
  if (!u.output.plutusData) continue;
  const d = decodeSentinelDatum(u.output.plutusData);
  if (d.kind === "SpendState") states.push({ utxo: u, state: d.state }); else funds.push(u);
}
const policyUtxos = await provider.fetchAddressUTxOs(owner.address);
const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
const pUtxo = policyUtxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit));
const snap = { state: states[0].state, utxo: states[0].utxo, walletUtxos: funds, policyUtxo: pUtxo, policy: decodePolicyDatum(pUtxo.output.plutusData) };
console.log("run2-A state: nonce", snap.state.nonce, "windowSpend", snap.state.windowSpend.toString(), "funds", funds.map((u) => lovelaceOf(u).toString()).join(","));
const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
console.log("demo agent UTXOs:", JSON.stringify(agentUtxos.map((u) => ({ h: u.input.txHash.slice(0, 8), i: u.input.outputIndex, lovelace: lovelaceOf(u).toString() }))));
const collateral = agentUtxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= 5_000_000n).sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)))[0];
console.log("picked collateral:", collateral.input.txHash.slice(0, 12), "#", collateral.input.outputIndex, "value", lovelaceOf(collateral).toString());
const now = Date.now();
const { txHex } = await buildAgentSpendTx(
  {
    config, blueprint, policy: snap.policy, state: snap.state,
    refs: { walletUtxo: funds[0], stateUtxo: states[0].utxo, policyUtxo: pUtxo, collateralUtxo: collateral, payerUtxos: agentUtxos },
    payments: [{ address: owner.address, recipientPkh: owner.pkh, lovelace: 1_000_000n }],
    agentAddress: agent.address, validityLowerMs: now, validityUpperMs: now + 600_000,
  },
  { fetcher: provider },
);
// --- decode (keys by shape, not by assumed number: cbor Set-encoding shifts nothing,
// but print every key with its shape so the mapping is explicit) ---
const decoded = decodeFirstSync(Buffer.from(txHex, "hex"));
const body = decoded[0];
const hex = (b) => Buffer.isBuffer(b) ? b.toString("hex") : String(b);
const asSet = (v) => (v instanceof Set ? [...v] : (Array.isArray(v) ? v : []));
const pairList = (v) => asSet(v).map(([h, i]) => `${hex(h).slice(0, 12)}#${i}`);
console.log("body keys:", [...body.keys()].sort((a, b) => a - b).join(","));
for (const k of [...body.keys()].sort((a, b) => a - b)) {
  const v = body.get(k);
  if (k === 0) console.log("  key 0 inputs:", JSON.stringify(pairList(v)));
  else if (k === 2) console.log("  key 2 fee:", String(v));
  else if (v instanceof Set) console.log(`  key ${k} Set:`, JSON.stringify(pairList(v).length ? pairList(v) : [...v].map((x) => (Buffer.isBuffer(x) ? hex(x).slice(0, 16) : String(x)))));
  else if (typeof v === "number" || typeof v === "bigint") console.log(`  key ${k} number:`, String(v));
  else if (Array.isArray(v)) console.log(`  key ${k} array len ${v.length}:`, JSON.stringify(v).slice(0, 200));
  else console.log(`  key ${k}:`, typeof v);
}
const inputs = pairList(body.get(0));
// collateral inputs: the Set-valued key whose entries are [hash, index] pairs
// and whose hash matches the picked collateral tx (key 10 in CDDL; locate by shape).
let collKey = null, collInputs = [];
for (const k of body.keys()) {
  const v = body.get(k);
  if (v instanceof Set && [...v].every((e) => Array.isArray(e) && e.length === 2 && Buffer.isBuffer(e[0]))) {
    const pairs = pairList(v);
    if (pairs.some((p) => p.startsWith(collateral.input.txHash.slice(0, 12)))) { collKey = k; collInputs = pairs; }
  }
}
console.log("collateral inputs at key", collKey, ":", JSON.stringify(collInputs));
const overlap = inputs.filter((x) => collInputs.includes(x));
console.log("OVERLAP regular ∩ collateral:", JSON.stringify(overlap));
// totalCollateral: the small integer key (~1.5x fee)
for (const k of body.keys()) {
  const v = body.get(k);
  if ((typeof v === "number" || typeof v === "bigint") && Number(v) > 1000 && Number(v) < 10_000_000 && k !== 2 && k !== 3) console.log(`  candidate totalCollateral key ${k} =`, String(v));
}
try {
  const signed = await agent.wallet.signTx(txHex, true);
  const hash = await submitTxWithRetry(provider, signed);
  console.log("SPEND SUBMITTED:", hash);
  const { awaitTransactionConfirmation } = await import("@meshsdk/core");
  await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
  console.log("SPEND CONFIRMED on chain");
} catch (e) {
  console.log("SPEND FAILED:", shortErr(e));
}
