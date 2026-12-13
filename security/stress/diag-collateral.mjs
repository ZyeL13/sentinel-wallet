#!/usr/bin/env node
/** DIAGNOSTIC for the systematic InsufficientCollateral failures in RT-02
 *  launches 3-4 (S4/S6/S7-cleanup/D-cleanup, N=5 wave).
 *  Builds a fresh disposable wallet with a fresh agent key, then builds ONE
 *  agent spend and dumps the UNSIGNED tx body's collateral fields BEFORE
 *  submitting: collateral inputs (+values), totalCollateral, fee, regular
 *  inputs — so the ledger's InsufficientCollateral numbers can be checked
 *  against what the builder actually put in the tx. Then submits and
 *  records the ledger verdict. Read the output, do not trust the summary. */
import { readFileSync } from "node:fs";
import bip39 from "bip39";
import cborPkg from "cbor";
const { decodeFirstSync } = cborPkg;
import {
  KoiosProvider, MeshTxBuilder, MeshWallet, resolvePaymentKeyHash,
} from "@meshsdk/core";
import {
  buildAgentSpendTx, buildSetupTx, decodePolicyDatum, decodeSentinelDatum,
  encodeSentinelDatum, loadBlueprint, retryingFetcher, sentinelScript,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shortErr = (e) => (typeof e === "string" ? e : ((e instanceof Error ? e.message : String(e)) || "")).replace(/\s+/g, " ").slice(0, 300);
const lovelaceOf = (u) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

async function loadWallet(mnemonic) {
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: mnemonic.split(/\s+/) } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, pkh: resolvePaymentKeyHash(address) };
}
const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(bip39.generateMnemonic(256));
console.log("diag agent:", agent.address);
console.log("diag agent UTXOs at start:", JSON.stringify((await provider.fetchAddressUTxOs(agent.address)).map((u) => ({ h: u.input.txHash.slice(0, 8), i: u.input.outputIndex, lovelace: lovelaceOf(u).toString() }))));

const policy = {
  ownerPkh: owner.pkh, agentPkh: agent.pkh,
  maxTxLovelace: 5_000_000n, maxWindowSpending: 100_000_000n,
  allowedDestinations: [owner.pkh], allowedAssetPolicies: [],
  agentExpiryMs: Date.now() + 7 * 24 * 3600_000,
  cooldownMs: 0, windowMs: 86_400_000, policyVersion: 1,
};
function pickUtxoRandom(utxos, min, label) {
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min);
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min}`);
  return c[Math.floor(Math.random() * c.length)];
}
// --- setup + fund (retries like the harness) ---
let config = null;
for (let attempt = 1; attempt <= 5 && !config; attempt++) {
  try {
    const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
    const seed = pickUtxoRandom(ownerUtxos, 15_000_000n, "seed");
    const collateral = pickUtxoRandom(ownerUtxos.filter((u) => u.input.txHash !== seed.input.txHash || u.input.outputIndex !== seed.input.outputIndex), 5_000_000n, "collateral");
    const setup = await buildSetupTx(
      { config: { network: "Preprod", sentinelAddress: "", policyAddress: owner.address, policyNft: { policyId: "", assetNameHex: "53454e54494e454c" } }, blueprint, policy, seedUtxo: seed, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    const signed = await owner.wallet.signTx(setup.txHex, true);
    const hash = await submitTxWithRetry(provider, signed);
    console.log("diag setup:", hash);
    const { awaitTransactionConfirmation } = await import("@meshsdk/core");
    await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
    config = { network: "Preprod", sentinelAddress: setup.sentinelAddress, policyAddress: owner.address, policyNft: { policyId: setup.policyId, assetNameHex: "53454e54494e454c" } };
  } catch (e) { console.log(`setup attempt ${attempt} failed: ${shortErr(e)}`); if (!/BadInputsUTxO|inputs.*spent|all inputs/i.test(shortErr(e))) throw e; await sleep(20_000); }
}
if (!config) throw new Error("diag setup failed");
for (let attempt = 1; attempt <= 5; attempt++) {
  try {
    const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
    const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: owner.pkh });
    const fundTx = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
      .txOut(config.sentinelAddress, [{ unit: "lovelace", quantity: "20000000" }])
      .txOutInlineDatumValue(walletDatum, "Mesh")
      .txOut(agent.address, [{ unit: "lovelace", quantity: "10000000" }])
      .changeAddress(owner.address).selectUtxosFrom(ownerUtxos).complete();
    const signed = await owner.wallet.signTx(fundTx, true);
    const hash = await submitTxWithRetry(provider, signed);
    console.log("diag funding:", hash);
    const { awaitTransactionConfirmation } = await import("@meshsdk/core");
    await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
    break;
  } catch (e) { console.log(`funding attempt ${attempt} failed: ${shortErr(e)}`); if (attempt === 5) throw e; await sleep(20_000); }
}
console.log("diag sentinel:", config.sentinelAddress);
// --- read state + build one spend ---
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
const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
console.log("diag agent UTXOs before spend:", JSON.stringify(agentUtxos.map((u) => ({ h: u.input.txHash.slice(0, 8), i: u.input.outputIndex, lovelace: lovelaceOf(u).toString() }))));
const collateral = agentUtxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= 5_000_000n).sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)))[0];
console.log("diag picked collateral:", collateral.input.txHash.slice(0, 12), "#", collateral.input.outputIndex, "value", lovelaceOf(collateral).toString());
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
// --- decode the unsigned tx body (defensive: cbor's container types vary) ---
import { writeFileSync } from "node:fs";
writeFileSync(`${ROOT}security/stress/diag-tx.hex`, txHex);
const decoded = decodeFirstSync(Buffer.from(txHex, "hex"));
console.log("diag decode: top-level is", Array.isArray(decoded) ? "array" : typeof decoded, "len", decoded?.length);
const body = Array.isArray(decoded) ? decoded[0] : decoded;
console.log("diag decode: body is", body?.constructor?.name, "keys:", body instanceof Map ? [...body.keys()] : Object.keys(body ?? {}));
const get = (k) => (body instanceof Map ? body.get(k) : body?.[k]);
const asArray = (v) => (Array.isArray(v) ? v : (v && typeof v[Symbol.iterator] === "function" ? [...v] : []));
const hex = (b) => Buffer.isBuffer(b) ? b.toString("hex") : String(b);
const num = (v) => (typeof v === "bigint" ? v.toString() : String(v));
const inputs = asArray(get(0)).map(([h, i]) => `${hex(h).slice(0, 12)}#${i}`);
const collInputs = asArray(get(10)).map(([h, i]) => `${hex(h).slice(0, 12)}#${i}`);
console.log("diag tx body:");
console.log("  regular inputs:", JSON.stringify(inputs));
console.log("  collateral inputs:", JSON.stringify(collInputs));
console.log("  totalCollateral (key 14):", get(14) !== undefined ? num(get(14)) : "(absent)");
console.log("  fee (key 2):", num(get(2)));
const collRet = get(13);
console.log("  collateral return (key 13):", collRet ? JSON.stringify([collRet[0], num(asArray(collRet[1]).find((a) => a[0] === "lovelace")?.[1] ?? asArray(collRet[1])[0][1])]) : "(absent)");
const agentUtxoMap = new Map(agentUtxos.map((u) => [`${u.input.txHash.slice(0, 12)}#${u.input.outputIndex}`, lovelaceOf(u).toString()]));
for (const c of collInputs) console.log(`  collateral input ${c} value in agent UTXO set: ${agentUtxoMap.get(c) ?? "NOT AN AGENT UTXO"}`);
const overlap = inputs.filter((x) => collInputs.includes(x));
console.log("  OVERLAP regular-input ∩ collateral-input:", JSON.stringify(overlap));
// --- submit and record the ledger verdict ---
try {
  const signed = await agent.wallet.signTx(txHex, true);
  const hash = await submitTxWithRetry(provider, signed);
  console.log("diag spend SUBMITTED:", hash);
  const { awaitTransactionConfirmation } = await import("@meshsdk/core");
  await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
  console.log("diag spend CONFIRMED on chain");
} catch (e) {
  console.log("diag spend FAILED:", shortErr(e));
}
console.log("diag sentinel (for later recovery):", config.sentinelAddress, "policyId:", config.policyNft.policyId);
