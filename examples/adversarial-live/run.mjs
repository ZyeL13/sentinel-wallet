#!/usr/bin/env node
/**
 * Sentinel Wallet — adversarial LIVE tests (Preprod).
 *
 * These are the attacks the aiken mocks can only model, run against the
 * real ledger on a throwaway wallet:
 *
 *   1. FREEZE RACE: build a spend from the live state, then freeze the
 *      wallet and confirm the freeze, THEN submit the stale spend.
 *      Expected: the submit FAILS — the state UTXO it consumes is spent.
 *      (Freeze is not instantaneous; the race window is real, and the
 *      ledger — not the SDK — closes it.)
 *   2. REPLAY: take a confirmed spend's signed bytes and submit them
 *      again. Expected: FAILS — inputs already spent.
 *   3. DOUBLE-BUILD RACE: build two different spends from the SAME state
 *      snapshot, submit both. Expected: exactly one confirms; the other
 *      FAILS (same state UTXO).
 *
 * A failure here means the attack SUCCEEDED (bad). Every test asserts the
 * submit throws; the error is logged, not hidden.
 *
 * Run from the repo root: `node examples/adversarial-live/run.mjs`.
 * Log: examples/adversarial-live/run-2026-11-30.log
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  KoiosProvider,
  MeshTxBuilder,
  MeshWallet,
  awaitTransactionConfirmation,
  resolvePaymentKeyHash,
} from "@meshsdk/core";
import {
  buildAgentSpendTx,
  buildFreezeTx,
  buildRecoverTx,
  buildSetupTx,
  encodeSentinelDatum,
  loadBlueprint,
  retryingFetcher,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const LOG = `${ROOT}examples/adversarial-live/run-2026-11-30.log`;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(`${ROOT}.demo-keys/agent.mnemonic`, "utf8").trim();

const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const results = [];
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  appendFileSync(LOG, line + "\n");
}
function step(name, fn) {
  return (async () => {
    log(`\n===== ${name} =====`);
    const t0 = Date.now();
    try {
      const detail = await fn();
      log(`PASS (${((Date.now() - t0) / 1000).toFixed(0)}s) ${detail ?? ""}`);
      results.push({ step: name, pass: true, detail: detail ?? "" });
    } catch (e) {
      log(`FAIL: ${e.message}`);
      results.push({ step: name, pass: false, detail: e.message });
      throw e;
    }
  })();
}
function shortErr(e) {
  const s = typeof e === "string" ? e : ((e instanceof Error ? e.message : String(e)) || "");
  return s.replace(/\s+/g, " ").slice(0, 300);
}

writeFileSync(LOG, `Sentinel adversarial live tests — ${new Date().toISOString()}\n`);

async function loadWallet(mnemonic) {
  const wallet = new MeshWallet({
    networkId: 0, fetcher: provider, submitter: provider,
    key: { type: "mnemonic", words: mnemonic.split(/\s+/) },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, pkh: resolvePaymentKeyHash(address) };
}
function lovelaceOf(u) {
  return BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}
function pickUtxo(utxos, min, label) {
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min)
    .sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)));
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min}`);
  return c[0];
}
async function submitAndConfirm(wallet, txHex, label) {
  const signed = await wallet.signTx(txHex, true);
  const hash = await submitTxWithRetry(provider, signed);
  await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
  log(`${label}: ${hash}`);
  return { signed, hash };
}
async function submitExpectFailure(signed, label) {
  try {
    const hash = await submitTxWithRetry(provider, signed);
    throw new Error(`${label}: ATTACK SUCCEEDED — stale/replayed tx was accepted: ${hash}`);
  } catch (e) {
    if (e.message?.startsWith(`${label}: ATTACK SUCCEEDED`)) throw e;
    log(`${label}: rejected as expected — ${shortErr(e)}`);
    return shortErr(e);
  }
}

const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);
let config;
let policy;
let state;
let lastSpendAt = 0;

async function readState() {
  const utxos = await provider.fetchAddressUTxOs(config.sentinelAddress);
  const { decodeSentinelDatum, decodePolicyDatum } = await import("@sentinel-wallet/sdk");
  let st = null;
  let walletUtxos = [];
  for (const u of utxos) {
    if (!u.output.plutusData) continue;
    const d = decodeSentinelDatum(u.output.plutusData);
    if (d.kind === "SpendState") st = { utxo: u, state: d.state };
    else walletUtxos.push(u);
  }
  if (!st) throw new Error("state UTXO not found");
  const policyUtxos = await provider.fetchAddressUTxOs(config.policyAddress);
  const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
  const pUtxo = policyUtxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit));
  if (!pUtxo?.output.plutusData) throw new Error("policy UTXO not found");
  return { ...st, walletUtxos, policyUtxo: pUtxo, policy: decodePolicyDatum(pUtxo.output.plutusData) };
}

async function buildSpend(amount, stateSnap) {
  const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
  const collateral = pickUtxo(agentUtxos, 5_000_000n, "collateral");
  const now = Date.now();
  const { txHex } = await buildAgentSpendTx(
    {
      config, blueprint, policy: stateSnap.policy, state: stateSnap.state,
      refs: {
        walletUtxo: stateSnap.walletUtxos[0],
        stateUtxo: stateSnap.utxo,
        policyUtxo: stateSnap.policyUtxo,
        collateralUtxo: collateral,
        payerUtxos: agentUtxos,
      },
      payments: [{ address: owner.address, recipientPkh: owner.pkh, lovelace: BigInt(amount) }],
      agentAddress: agent.address,
      validityLowerMs: now,
      validityUpperMs: now + 600_000,
    },
    { fetcher: provider },
  );
  return txHex;
}

await step("0. setup adversarial wallet (20 tADA, cooldown 60s)", async () => {
  let ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const pol = {
    ownerPkh: owner.pkh, agentPkh: agent.pkh,
    maxTxLovelace: 5_000_000n, maxWindowSpending: 20_000_000n,
    allowedDestinations: [owner.pkh], allowedAssetPolicies: [],
    agentExpiryMs: Date.now() + 7 * 24 * 3600_000,
    cooldownMs: 60_000, windowMs: 432_000_000, policyVersion: 1,
  };
  const seed = pickUtxo(ownerUtxos, 15_000_000n, "seed");
  const collateral = pickUtxo(ownerUtxos.filter((u) => u.input.txHash !== seed.input.txHash), 5_000_000n, "collateral");
  const setup = await buildSetupTx(
    { config: { network: "Preprod", sentinelAddress: "", policyAddress: owner.address, policyNft: { policyId: "", assetNameHex: "53454e54494e454c" } }, blueprint, policy: pol, seedUtxo: seed, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
    { fetcher: provider },
  );
  await submitAndConfirm(owner.wallet, setup.txHex, "setup");
  config = { network: "Preprod", sentinelAddress: setup.sentinelAddress, policyAddress: owner.address, policyNft: { policyId: setup.policyId, assetNameHex: "53454e54494e454c" } };
  policy = pol;
  ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: owner.pkh });
  const fundTx = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
    .txOut(setup.sentinelAddress, [{ unit: "lovelace", quantity: "20000000" }])
    .txOutInlineDatumValue(walletDatum, "Mesh")
    .txOut(agent.address, [{ unit: "lovelace", quantity: "10000000" }])
    .changeAddress(owner.address)
    .selectUtxosFrom(ownerUtxos)
    .complete();
  await submitAndConfirm(owner.wallet, fundTx, "funding");
  return `sentinel ${setup.sentinelAddress}`;
});

await step("1. FREEZE RACE — stale pre-freeze spend must fail", async () => {
  const snap = await readState();
  const staleTx = await buildSpend(1_000_000, snap);
  // Freeze and confirm BEFORE the stale spend is submitted.
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const { txHex: freezeTx } = await buildFreezeTx(
    { config, blueprint, policy, state: snap.state, stateUtxo: snap.utxo, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
    "freeze", { fetcher: provider },
  );
  await submitAndConfirm(owner.wallet, freezeTx, "freeze");
  const signedStale = await agent.wallet.signTx(staleTx, true);
  return submitExpectFailure(signedStale, "stale spend after freeze");
});

await step("2. unfreeze (setup for the replay test)", async () => {
  const snap = await readState();
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const { txHex } = await buildFreezeTx(
    { config, blueprint, policy, state: snap.state, stateUtxo: snap.utxo, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
    "unfreeze", { fetcher: provider },
  );
  await submitAndConfirm(owner.wallet, txHex, "unfreeze");
  return "wallet unfrozen";
});

await step("3. REPLAY — resubmitting a confirmed spend must fail", async () => {
  const snap = await readState();
  const txHex = await buildSpend(1_000_000, snap);
  const { signed, hash } = await submitAndConfirm(agent.wallet, txHex, "spend");
  lastSpendAt = Date.now();
  log(`confirmed spend to replay: ${hash}`);
  return submitExpectFailure(signed, "replayed spend");
});

await step("4. DOUBLE-BUILD RACE — two spends, one state: exactly one confirms", async () => {
  const wait = 65_000 - (Date.now() - lastSpendAt);
  if (wait > 0) {
    log(`cooldown: waiting ${(wait / 1000).toFixed(0)}s…`);
    await new Promise((r) => setTimeout(r, wait));
  }
  const snap = await readState();
  // Cooldown: 60 s since the step-3 spend; the freeze/unfreeze + reads took longer.
  const txA = await buildSpend(1_000_000, snap);
  const txB = await buildSpend(2_000_000, snap);
  const a = await submitAndConfirm(agent.wallet, txA, "spend A");
  const errB = await submitExpectFailure(await agent.wallet.signTx(txB, true), "spend B (same state)");
  return `A confirmed ${a.hash}; B rejected`;
});

await step("5. recover + final read-back", async () => {
  const snap = await readState();
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const { txHex, recoveredLovelace } = await buildRecoverTx(
    { config, blueprint, policy, walletUtxos: snap.walletUtxos, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
    { fetcher: provider },
  );
  await submitAndConfirm(owner.wallet, txHex, "recover");
  const after = await readState();
  if (after.state.nonce !== 4) throw new Error(`expected final nonce 4, got ${after.state.nonce}`);
  if (after.state.windowSpend !== 2_000_000n) throw new Error(`expected windowSpend 2000000, got ${after.state.windowSpend}`);
  if (after.state.frozen !== false) throw new Error("expected final state unfrozen");
  if (after.walletUtxos.length !== 0) throw new Error("expected wallet empty after recovery");
  return `recovered ${recoveredLovelace} lovelace; nonce 4, windowSpend 2,000,000, unfrozen`;
});

const failed = results.filter((r) => !r.pass).length;
log("\n===== SUMMARY =====");
for (const r of results) log(`${r.pass ? "PASS" : "FAIL"}  ${r.step}  ${r.detail}`);
log(failed === 0 ? "ALL ADVERSARIAL LIVE TESTS PASSED — all three attacks failed on-chain" : `${failed} STEP(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
