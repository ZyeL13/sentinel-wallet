#!/usr/bin/env node
/**
 * Sentinel Wallet — RED TEAM 07: LIVE Preprod validation of the State-NFT
 * dual-mint fix (applied 2026-11-30 ~20:20-20:40 WIB).
 *
 * Scenarios (fresh disposable Preprod wallet, NEW code only):
 *   S1 SETUP        — fresh wallet; verify setup mints exactly 1 SENTINEL +
 *                     1 STATE, Policy UTXO carries SENTINEL, SpendState UTXO
 *                     carries STATE, sentinel address matches the NEW spend
 *                     hash derivation.
 *   S2 UNIQUENESS   — via Koios, exactly ONE UTXO in existence carries the
 *                     STATE token (the live leg of the RT-01 fix; the mock
 *                     alone cannot prove uniqueness).
 *   S3 HONEST SPEND — L2a shape (maxTx 5 tADA, maxWindow 5 tADA, cooldown 0):
 *                     spend 4 tADA, must CONFIRM; nonce 0->1, window 4M.
 *   S4 MIXED RETRY  — the exact L2a attack (funds AgentSpend 2M + state
 *                     OwnerFreeze, owner-signed). EXPECTED: REJECTED at
 *                     submit. Chain state must be UNCHANGED afterwards.
 *                     If it CONFIRMS, the fix FAILED: stop, recover, report.
 *   S5 FREEZE       — freeze -> frozen true -> unfreeze -> frozen false
 *                     (validates the buildFreezeTx NFT-forwarding fix live).
 *   S6 RECOVERY     — recover all funds; residue exactly the 2 tADA state
 *                     UTXO (by design).
 *
 * HARD BOUNDARIES: Preprod only. Demo keys never printed. NO RT-01 live
 * planted-state proof (standing safety boundary) — the planted-state fix
 * stands as mock-proven (stress S1 flipped to fail-test).
 *
 * Every outcome is verified on-chain (Koios reads), never from SDK
 * return values alone. Run from the repo root:
 *   node security/stress/rt07-fix-live.mjs
 * Logs: security/stress/rt07-log-2026-11-30.txt + .jsonl
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import bip39 from "bip39";
import {
  KoiosProvider,
  MeshTxBuilder,
  MeshWallet,
  SLOT_CONFIG_NETWORK,
  awaitTransactionConfirmation,
  resolvePaymentKeyHash,
  unixTimeToEnclosingSlot,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
} from "@meshsdk/core";
import {
  AGENT_SPEND_EX_UNITS,
  ADMIN_EX_UNITS,
  buildAgentSpendTx,
  buildFreezeTx,
  buildRecoverTx,
  buildSetupTx,
  decodePolicyDatum,
  decodeSentinelDatum,
  encodeSentinelDatum,
  loadBlueprint,
  retryingFetcher,
  sentinelScript,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const LOG_TXT = `${ROOT}security/stress/rt07-log-2026-11-30.txt`;
const LOG_JSONL = `${ROOT}security/stress/rt07-log-2026-11-30.jsonl`;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
// Resume mode (RT07_RESUME=1): reuses the wallet + agent key from the
// first run (which aborted in S4 when Mesh's build-time evaluator
// rejected the mixed tx). The agent mnemonic is reloaded from disk so
// the policy's agent_pkh still matches; nothing is re-setup.
const RESUME = process.env.RT07_RESUME === "1";
const RESUME_POLICY_ID = "805316cd7c1a856765589786d42a236b8d117a2e7b927ecb98633684";
const RESUME_SENTINEL = "addr_test1wp9pd605e75fkrlfkqemd996s5cd6eypx0taafw8nnxyapcdqp3aq";
const RESUME_SETUP_HASH = "7c155d3d8679f68cebd426203fd446dad06c9f8b9feba17a684dafba2d9500d9";
const RESUME_FUND_HASH = "8bcaa33970f010a54436cecfc8f120061acbb159575ee9826204ae22d3b1e017";
const AGENT_MN = RESUME
  ? readFileSync(`${ROOT}security/stress/.rt07-agent.mnemonic`, "utf8").trim()
  : bip39.generateMnemonic(256);
const SENTINEL_NAME_HEX = "53454e54494e454c";
const STATE_NAME_HEX = "5354415445";
const EXPECTED_SPEND_HASH = "ff2b71e1949c66dc1d51ab8bb32d67bb281c3f9e5be8d41ee0215712";

const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const results = [];
const violations = [];
const ledger = [];

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { console.log(line); } catch {}
  appendFileSync(LOG_TXT, line + "\n");
}
process.on("uncaughtException", (e) => {
  try { appendFileSync(LOG_TXT, `[${new Date().toISOString()}] UNCAUGHT: ${e?.stack ?? e}\n`); } catch {}
  process.exit(2);
});
process.on("unhandledRejection", (e) => {
  try { appendFileSync(LOG_TXT, `[${new Date().toISOString()}] UNHANDLED REJECTION: ${e?.stack ?? e}\n`); } catch {}
  process.exit(2);
});
function jevent(obj) {
  appendFileSync(LOG_JSONL, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n");
}
function shortErr(e) {
  const s = typeof e === "string" ? e : ((e instanceof Error ? e.message : String(e)) || "");
  return s.replace(/\s+/g, " ").slice(0, 500);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!RESUME) {
  writeFileSync(LOG_TXT, `RED TEAM 07 fix live validation — ${new Date().toISOString()}\n`);
  writeFileSync(LOG_JSONL, "");
  writeFileSync(`${ROOT}security/stress/.rt07-agent.mnemonic`, AGENT_MN, { mode: 0o600 });
} else {
  appendFileSync(LOG_TXT, `\n--- RESUME ${new Date().toISOString()} (S4-S6 on the first run's wallet) ---\n`);
}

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
function assetsOf(u) {
  return u.output.amount.filter((a) => a.unit !== "lovelace").map((a) => `${a.unit}:${a.quantity}`);
}
function pickUtxo(utxos, min, label) {
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min)
    .sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)));
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min}`);
  return c[0];
}
function pickUtxoRandom(utxos, min, label) {
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min);
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min}`);
  return c[Math.floor(Math.random() * c.length)];
}
async function checkOnChain(hash) {
  try {
    const info = await provider.fetchTxInfo(hash);
    return !!info;
  } catch {
    return false;
  }
}
async function pollConfirm(hashes, budgetMs = 180_000) {
  const seen = new Map();
  const start = Date.now();
  const pending = new Set(hashes);
  while (pending.size > 0 && Date.now() - start < budgetMs) {
    for (const h of [...pending]) {
      if (await checkOnChain(h)) {
        seen.set(h, Date.now() - start);
        pending.delete(h);
      }
    }
    if (pending.size > 0) await sleep(10_000);
  }
  return { seen, unseen: [...pending], elapsedMs: Date.now() - start };
}
async function submitAndConfirm(wallet, txHex, label) {
  const t0 = Date.now();
  const signed = await wallet.signTx(txHex, true);
  const hash = await submitTxWithRetry(provider, signed);
  await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
  const ms = Date.now() - t0;
  log(`${label}: ${hash} (submit+confirm ${Math.round(ms / 1000)}s)`);
  jevent({ kind: "confirmed", label, hash, ms });
  return { signed, hash, ms };
}

/** Koios REST with retries (raw reads the SDK does not expose). */
async function koiosPost(path, body, attempts = 5) {
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(`https://preprod.koios.rest/api/v1${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      log(`  koios ${path} attempt ${i} failed: ${shortErr(e)}`);
      if (i < attempts) await sleep(5_000);
    }
  }
  throw new Error(`koios ${path} failed after ${attempts} attempts: ${shortErr(lastErr)}`);
}
async function assetInfo(policyId, assetNameHex) {
  const rows = await koiosPost("/asset_info", { _asset_list: [[policyId, assetNameHex]] });
  return rows?.[0] ?? null;
}
async function assetUtxos(policyId, assetNameHex) {
  return await koiosPost("/asset_utxos", { _asset_list: [[policyId, assetNameHex]] });
}
async function assetTxs(policyId, assetNameHex) {
  return await koiosPost("/asset_txs", { _asset_policy: policyId, _asset_name: assetNameHex });
}

const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);
log(`owner: ${owner.address}`);
log(`run agent (fresh key, in-memory only): ${agent.address}`);

function basePolicy(overrides = {}) {
  return {
    ownerPkh: owner.pkh, agentPkh: agent.pkh,
    maxTxLovelace: 5_000_000n, maxWindowSpending: 5_000_000n,
    allowedDestinations: [owner.pkh], allowedAssetPolicies: [],
    agentExpiryMs: Date.now() + 7 * 24 * 3600_000,
    cooldownMs: 0, windowMs: 86_400_000, policyVersion: 1,
    ...overrides,
  };
}

async function setupWallet(tag, fundLovelace, policyOverrides = {}) {
  const pol = basePolicy(policyOverrides);
  let config = null;
  let setupHash = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
      const seed = pickUtxoRandom(ownerUtxos, 15_000_000n, "seed");
      const collateral = pickUtxoRandom(ownerUtxos.filter((u) => u.input.txHash !== seed.input.txHash || u.input.outputIndex !== seed.input.outputIndex), 5_000_000n, "collateral");
      const setup = await buildSetupTx(
        { config: { network: "Preprod", sentinelAddress: "", policyAddress: owner.address, policyNft: { policyId: "", assetNameHex: SENTINEL_NAME_HEX } }, blueprint, policy: pol, seedUtxo: seed, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
        { fetcher: provider },
      );
      const r = await submitAndConfirm(owner.wallet, setup.txHex, `${tag} setup`);
      setupHash = r.hash;
      config = { network: "Preprod", sentinelAddress: setup.sentinelAddress, policyAddress: owner.address, policyNft: { policyId: setup.policyId, assetNameHex: SENTINEL_NAME_HEX } };
      break;
    } catch (e) {
      lastErr = e;
      log(`${tag} setup attempt ${attempt} failed: ${shortErr(e)}`);
      if (!/BadInputsUTxO|inputs.*spent|all inputs|no (seed|collateral) UTXO/i.test(shortErr(e))) throw e;
      await sleep(90_000);
    }
  }
  if (!config) throw new Error(`${tag} setup failed after 5 attempts: ${shortErr(lastErr)}`);
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
      const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: owner.pkh });
      const fundTx = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
        .txOut(config.sentinelAddress, [{ unit: "lovelace", quantity: String(fundLovelace) }])
        .txOutInlineDatumValue(walletDatum, "Mesh")
        .changeAddress(owner.address)
        .selectUtxosFrom(ownerUtxos)
        .complete();
      const r = await submitAndConfirm(owner.wallet, fundTx, `${tag} funding ${fundLovelace} lovelace`);
      return { config, policy: pol, tag, setupHash, fundHash: r.hash };
    } catch (e) {
      log(`${tag} funding attempt ${attempt} failed: ${shortErr(e)}`);
      if (!/BadInputsUTxO|inputs.*spent|all inputs/i.test(shortErr(e))) throw e;
      await sleep(90_000);
    }
  }
  throw new Error(`${tag} funding failed after 5 attempts (setup is on chain at ${config.sentinelAddress} — recover manually)`);
}

async function readState(w) {
  const utxos = await provider.fetchAddressUTxOs(w.config.sentinelAddress);
  const states = [];
  const walletUtxos = [];
  for (const u of utxos) {
    if (!u.output.plutusData) continue;
    const d = decodeSentinelDatum(u.output.plutusData);
    if (d.kind === "SpendState") states.push({ utxo: u, state: d.state });
    else walletUtxos.push(u);
  }
  if (states.length === 0) throw new Error(`${w.tag}: state UTXO not found`);
  const policyUtxos = await provider.fetchAddressUTxOs(w.config.policyAddress);
  const nftUnit = `${w.config.policyNft.policyId}${w.config.policyNft.assetNameHex}`;
  const pUtxo = policyUtxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit));
  if (!pUtxo?.output.plutusData) throw new Error(`${w.tag}: policy UTXO not found`);
  const stateUnit = `${w.config.policyNft.policyId}${STATE_NAME_HEX}`;
  const stateHasNft = states[0].utxo.output.amount.some((a) => a.unit === stateUnit && a.quantity === "1");
  return {
    states, state: states[0].state, utxo: states[0].utxo, walletUtxos,
    policyUtxo: pUtxo, policy: decodePolicyDatum(pUtxo.output.plutusData),
    stateHasNft, allUtxos: utxos,
  };
}

/** Poll readState until predicate passes (Koios tip lag) or budget ends. */
async function readStateUntil(w, pred, label, budgetMs = 300_000) {
  const start = Date.now();
  let last = null;
  let lastErr = null;
  while (Date.now() - start < budgetMs) {
    try {
      last = await readState(w);
      if (pred(last)) return last;
    } catch (e) { lastErr = e; }
    await sleep(30_000);
  }
  throw new Error(`readStateUntil(${label}) timed out after ${Math.round(budgetMs / 1000)}s; last=${last ? JSON.stringify({ nonce: last.state.nonce, windowSpend: String(last.state.windowSpend), frozen: last.state.frozen }) : "null"} err=${shortErr(lastErr)}`);
}

function fundsTotal(snap) {
  return snap.walletUtxos.reduce((s, u) => s + lovelaceOf(u), 0n);
}

async function buildSpend(w, snap, amount) {
  const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
  const collateral = pickUtxo(agentUtxos, 5_000_000n, "collateral");
  const now = Date.now();
  const t0 = Date.now();
  const { txHex } = await buildAgentSpendTx(
    {
      config: w.config, blueprint, policy: snap.policy, state: snap.state,
      refs: {
        walletUtxo: snap.walletUtxos[0],
        stateUtxo: snap.utxo,
        policyUtxo: snap.policyUtxo,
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
  return { txHex, buildMs: Date.now() - t0 };
}

async function buildFreeze(w, snap, kind) {
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const { txHex } = await buildFreezeTx(
    { config: w.config, blueprint, policy: snap.policy, state: snap.state, stateUtxo: snap.utxo, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
    kind,
    { fetcher: provider },
  );
  return { txHex };
}

async function buildRecover(w, snap) {
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const { txHex, recoveredLovelace } = await buildRecoverTx(
    { config: w.config, blueprint, policy: snap.policy, walletUtxos: snap.walletUtxos, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
    { fetcher: provider },
  );
  return { txHex, recoveredLovelace };
}

function slotStartMs(ms) {
  const cfg = SLOT_CONFIG_NETWORK.preprod;
  const slot = unixTimeToEnclosingSlot(ms, cfg);
  return cfg.zeroTime + (slot - cfg.zeroSlot) * cfg.slotLength;
}

/**
 * Hand-built tx with an arbitrary redeemer per script input.
 * outputs: [{ address, lovelace, datum?, assets? }]
 */
async function buildMixedTx(w, inputs, outputs, opts) {
  const { scriptCbor } = sentinelScript(blueprint, w.config.policyNft.policyId, w.config.policyNft.assetNameHex);
  // evaluator: null disables Mesh's build-time script evaluation (the
  // default OfflineEvaluatorScalus). The mixed tx is SUPPOSED to fail
  // validation; with evaluation on, complete() throws before the tx can
  // reach submit. With evaluation off, complete() still computes the fee
  // from the declared ex-units and assembles well-formed witnesses, so
  // the CARDANO NODE performs the evaluation at submit time.
  // (completeSync() is NOT a substitute: it emits fee 0 + supplemental
  // datums, and the node rejects it with FeeTooSmallUTxO before ever
  // evaluating scripts — proven by the superseded S4 attempt.)
  const builder = new MeshTxBuilder({ fetcher: provider, network: "preprod", verbose: false, evaluator: null });
  const redeemerFor = (r) => [mConStr0([]), mConStr1([]), mConStr2([]), mConStr3([])][r];
  for (const inp of inputs) {
    const datumHex = encodeSentinelDatum(inp.datum);
    builder
      .spendingPlutusScriptV3()
      .txIn(inp.utxo.input.txHash, inp.utxo.input.outputIndex, inp.utxo.output.amount, inp.utxo.output.address)
      .txInScript(scriptCbor)
      .txInInlineDatumPresent()
      .txInDatumValue(datumHex, "Mesh")
      .txInRedeemerValue(redeemerFor(inp.redeemer), "Mesh", inp.redeemer === 0 ? AGENT_SPEND_EX_UNITS : ADMIN_EX_UNITS);
  }
  if (opts.policyRefUtxo) builder.readOnlyTxInReference(opts.policyRefUtxo.input.txHash, opts.policyRefUtxo.input.outputIndex);
  builder.txInCollateral(opts.collateralUtxo.input.txHash, opts.collateralUtxo.input.outputIndex, opts.collateralUtxo.output.amount, opts.collateralUtxo.output.address);
  if (opts.validityLowerMs) builder.invalidBefore(unixTimeToEnclosingSlot(opts.validityLowerMs, SLOT_CONFIG_NETWORK.preprod));
  if (opts.validityUpperMs) builder.invalidHereafter(unixTimeToEnclosingSlot(opts.validityUpperMs, SLOT_CONFIG_NETWORK.preprod));
  builder.selectUtxosFrom(opts.payerUtxos).changeAddress(opts.changeAddress);
  for (const pk of (opts.requiredSigners ?? [])) builder.requiredSignerHash(pk);
  for (const o of outputs) {
    builder.txOut(o.address, [{ unit: "lovelace", quantity: String(o.lovelace) }, ...(o.assets ?? [])]);
    if (o.datum) builder.txOutInlineDatumValue(encodeSentinelDatum(o.datum), "Mesh");
  }
  return builder.complete();
}

async function signBoth(txHex) {
  const partial = await agent.wallet.signTx(txHex, true);
  return owner.wallet.signTx(partial, true);
}

/** Mixed tx: funds input AgentSpend (pays out) + state input OwnerFreeze. */
async function buildMixedFreezeSpend(w, snap, amount, lb, upperMs) {
  const lbSlot = slotStartMs(lb);
  const frozen = { ...snap.state, frozen: true, nonce: snap.state.nonce + 1 };
  const fu = snap.walletUtxos[0];
  const su = snap.utxo;
  const stateUnit = `${w.config.policyNft.policyId}${STATE_NAME_HEX}`;
  const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
  const collateral = pickUtxo(agentUtxos, 5_000_000n, "collateral");
  const txHex = await buildMixedTx(w,
    [
      { utxo: fu, datum: { kind: "WalletFunds", ownerPkh: owner.pkh }, redeemer: 0 },
      { utxo: su, datum: { kind: "SpendState", state: snap.state }, redeemer: 1 },
    ],
    [
      { address: owner.address, lovelace: amount },
      { address: w.config.sentinelAddress, lovelace: Number(lovelaceOf(fu)) - amount, datum: { kind: "WalletFunds", ownerPkh: owner.pkh } },
      // State output MUST carry the STATE NFT (else the tx would fail for
      // the wrong reason and prove nothing about the redeemer lock).
      { address: w.config.sentinelAddress, lovelace: Number(lovelaceOf(su)), datum: { kind: "SpendState", state: frozen }, assets: [{ unit: stateUnit, quantity: "1" }] },
    ],
    { policyRefUtxo: snap.policyUtxo, validityLowerMs: lbSlot, validityUpperMs: upperMs, requiredSigners: [agent.pkh, owner.pkh], collateralUtxo: collateral, payerUtxos: agentUtxos, changeAddress: agent.address },
  );
  return { txHex, frozen, lbSlot };
}

async function scenario(name, fn) {
  log(`\n===== ${name} =====`);
  const t0 = Date.now();
  try {
    const detail = await fn();
    log(`RESULT (${Math.round((Date.now() - t0) / 1000)}s) ${detail}`);
    results.push({ scenario: name, pass: true, detail });
    return detail;
  } catch (e) {
    const detail = shortErr(e);
    log(`SCENARIO ERROR: ${detail}`);
    results.push({ scenario: name, pass: false, detail });
    throw e;
  }
}

let W = null;

async function main() {
  // S0 — preflight.
  await scenario("S0 preflight", async () => {
    // The blueprint hash is the authority: read it straight from plutus.json.
    const raw = JSON.parse(readFileSync(`${ROOT}contracts/plutus.json`, "utf8"));
    const spendHash = raw.validators.find((v) => v.title === "sentinel.sentinel.spend").hash;
    if (spendHash !== EXPECTED_SPEND_HASH) throw new Error(`blueprint spend hash ${spendHash} != expected ${EXPECTED_SPEND_HASH} — rebuild first`);
    const tip = await fetch("https://preprod.koios.rest/api/v1/tip").then((r) => r.json());
    const bal = (await provider.fetchAddressUTxOs(owner.address)).reduce((s, u) => s + lovelaceOf(u), 0n);
    log(`  blueprint spend hash OK: ${spendHash}`);
    log(`  tip block ${tip[0].block_no} time ${tip[0].block_time}; owner balance ${bal} lovelace`);
    return `spend hash ${spendHash.slice(0, 12)}… OK; owner ${bal}`;
  });

  if (RESUME) {
    await scenario("S1-S3 resume verify", async () => {
      W = { config: { network: "Preprod", sentinelAddress: RESUME_SENTINEL, policyAddress: owner.address, policyNft: { policyId: RESUME_POLICY_ID, assetNameHex: SENTINEL_NAME_HEX } }, policy: null, tag: "RT07", setupHash: RESUME_SETUP_HASH, fundHash: RESUME_FUND_HASH };
      const snap = await readState(W);
      log(`  resumed wallet: nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend} frozen ${snap.state.frozen} funds ${fundsTotal(snap)} stateHasNft ${snap.stateHasNft}`);
      if (snap.state.nonce !== 1 || snap.state.windowSpend !== 4_000_000n || snap.state.frozen || fundsTotal(snap) !== 16_000_000n || !snap.stateHasNft) throw new Error("resumed wallet state is not the post-S3 state");
      return `resumed at nonce 1 window 4M funds 16M`;
    });
  } else {
  // S1 — setup (incl. agent pre-split for fees/collateral).
  await scenario("S1 setup", async () => {
    let splitDone = false;
    for (let attempt = 1; attempt <= 3 && !splitDone; attempt++) {
      try {
        const ownerUtxos0 = await provider.fetchAddressUTxOs(owner.address);
        const splitBuilder = new MeshTxBuilder({ fetcher: provider, network: "preprod" });
        for (let i = 0; i < 8; i++) splitBuilder.txOut(agent.address, [{ unit: "lovelace", quantity: "5000000" }]);
        const splitBuilt = await splitBuilder.changeAddress(owner.address).selectUtxosFrom(ownerUtxos0).complete();
        await submitAndConfirm(owner.wallet, splitBuilt, "agent pre-split 8x5 tADA");
        splitDone = true;
      } catch (e) {
        log(`  agent pre-split attempt ${attempt} failed: ${shortErr(e)}`);
        if (!/BadInputsUTxO|inputs.*spent|all inputs/i.test(shortErr(e))) throw e;
        await sleep(90_000);
      }
    }
    if (!splitDone) throw new Error("agent pre-split failed after 3 attempts");
    W = await setupWallet("RT07", 20_000_000, { maxTxLovelace: 5_000_000n, maxWindowSpending: 5_000_000n, cooldownMs: 0 });
    log(`  setup tx: ${W.setupHash}`);
    log(`  policy id: ${W.config.policyNft.policyId}`);
    log(`  sentinel address: ${W.config.sentinelAddress}`);
    // Address must match the NEW spend-hash derivation.
    const derived = sentinelScript(blueprint, W.config.policyNft.policyId, SENTINEL_NAME_HEX).address;
    if (derived !== W.config.sentinelAddress) throw new Error(`sentinel address mismatch: derived ${derived} != setup ${W.config.sentinelAddress}`);
    log(`  sentinel address matches NEW-code derivation`);
    await sleep(90_000);
    const snap = await readStateUntil(W, (s) => s.state.nonce === 0 && fundsTotal(s) === 20_000_000n, "setup state");
    log(`  state: nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend} frozen ${snap.state.frozen}; funds ${fundsTotal(snap)}; stateHasNft ${snap.stateHasNft}`);
    if (!snap.stateHasNft) throw new Error("SpendState UTXO does NOT carry the STATE NFT");
    const pUtxo = snap.policyUtxo;
    const nftUnit = `${W.config.policyNft.policyId}${SENTINEL_NAME_HEX}`;
    if (!pUtxo.output.amount.some((a) => a.unit === nftUnit && a.quantity === "1")) throw new Error("Policy UTXO does NOT carry the SENTINEL NFT");
    log(`  policy UTXO carries 1 SENTINEL; state UTXO carries 1 STATE`);
    // Mint verification via Koios: total supply + minting tx per token.
    const infoS = await assetInfo(W.config.policyNft.policyId, SENTINEL_NAME_HEX);
    const infoT = await assetInfo(W.config.policyNft.policyId, STATE_NAME_HEX);
    log(`  asset_info SENTINEL: total_supply=${infoS?.total_supply} minting_tx=${infoS?.minting_tx_hash}`);
    log(`  asset_info STATE: total_supply=${infoT?.total_supply} minting_tx=${infoT?.minting_tx_hash}`);
    if (infoS?.total_supply !== "1" || infoT?.total_supply !== "1") throw new Error("total supply is not exactly 1 for both tokens");
    if (infoS?.minting_tx_hash !== W.setupHash || infoT?.minting_tx_hash !== W.setupHash) throw new Error("minting tx is not the setup tx for both tokens");
    const txsS = await assetTxs(W.config.policyNft.policyId, SENTINEL_NAME_HEX);
    const txsT = await assetTxs(W.config.policyNft.policyId, STATE_NAME_HEX);
    log(`  asset_txs SENTINEL: ${txsS.length} tx(s); STATE: ${txsT.length} tx(s)`);
    if (txsS.length !== 1 || txsT.length !== 1) throw new Error("expected exactly 1 minting tx per token");
    jevent({ kind: "setup", setupHash: W.setupHash, fundHash: W.fundHash, policyId: W.config.policyNft.policyId, sentinelAddress: W.config.sentinelAddress });
    return `setup ${W.setupHash.slice(0, 12)}… policy ${W.config.policyNft.policyId.slice(0, 12)}… dual mint 1+1 verified`;
  });

  // S2 — STATE uniqueness (live, read-only).
  await scenario("S2 state uniqueness", async () => {
    const rows = await assetUtxos(W.config.policyNft.policyId, STATE_NAME_HEX);
    log(`  asset_utxos STATE: ${rows.length} UTXO(s)`);
    for (const r of rows) log(`    ${r.tx_hash}#${r.tx_index} @ ${r.address} value=${r.value}`);
    if (rows.length !== 1) throw new Error(`expected exactly 1 UTXO carrying STATE, found ${rows.length}`);
    const snap = await readState(W);
    const st = snap.utxo;
    if (rows[0].tx_hash !== st.input.txHash || rows[0].tx_index !== st.input.outputIndex) {
      throw new Error(`STATE holder ${rows[0].tx_hash}#${rows[0].tx_index} != state UTXO ${st.input.txHash}#${st.input.outputIndex}`);
    }
    jevent({ kind: "uniqueness", stateUtxos: rows.length, ref: `${rows[0].tx_hash}#${rows[0].tx_index}` });
    return `exactly 1 STATE UTXO, == SpendState UTXO ${rows[0].tx_hash.slice(0, 12)}…#${rows[0].tx_index}`;
  });

  // S3 — honest spend 4 tADA via the SDK.
  let spendHash = null;
  await scenario("S3 honest spend 4 tADA", async () => {
    const snap0 = await readState(W);
    log(`  before: nonce ${snap0.state.nonce} windowSpend ${snap0.state.windowSpend} funds ${fundsTotal(snap0)}`);
    const { txHex, buildMs } = await buildSpend(W, snap0, 4_000_000);
    log(`  spend built in ${buildMs}ms`);
    const r = await submitAndConfirm(agent.wallet, txHex, "honest spend 4 tADA");
    spendHash = r.hash;
    const snap = await readStateUntil(W, (s) => s.state.nonce === 1, "nonce 1 after spend");
    log(`  after: nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend} frozen ${snap.state.frozen} funds ${fundsTotal(snap)} stateHasNft ${snap.stateHasNft}`);
    if (snap.state.windowSpend !== 4_000_000n) throw new Error(`windowSpend ${snap.state.windowSpend} != 4000000`);
    if (snap.state.frozen) throw new Error("wallet frozen after honest spend");
    if (fundsTotal(snap) !== 16_000_000n) throw new Error(`funds ${fundsTotal(snap)} != 16000000`);
    if (!snap.stateHasNft) throw new Error("state UTXO lost the STATE NFT after spend");
    jevent({ kind: "honest_spend", hash: spendHash });
    return `CONFIRMED ${spendHash.slice(0, 12)}… nonce 1 window 4M funds 16M NFT kept`;
  });
  }

  // S4 — L2a mixed-redeemer retry. EXPECTED: REJECTED at submit.
  await scenario("S4 mixed-redeemer retry (L2a)", async () => {
    const snap = await readState(W);
    log(`  before: nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend} frozen ${snap.state.frozen} funds ${fundsTotal(snap)}`);
    const lb = Date.now();
    const { txHex } = await buildMixedFreezeSpend(W, snap, 2_000_000, lb, lb + 600_000);
    log(`  mixed tx built (funds AgentSpend 2M + state OwnerFreeze, both sigs)`);
    const signed = await signBoth(txHex);
    const t0 = Date.now();
    let rejection = null;
    let submittedHash = null;
    // A timing/transport rejection (OutsideValidityInterval, connection,
    // 502-504) proves NOTHING about the fix: the node checks the validity
    // interval before evaluating scripts, and submitTxWithRetry already
    // retries those for 180s. Only a script-evaluation failure counts.
    // If the first rejection is timing-shaped, re-submit the same bytes
    // once after the interval is certainly open; if it is STILL timing-
    // shaped, S4 is UNTESTED, not a pass.
    for (let attempt = 1; attempt <= 2 && !submittedHash && !rejection; attempt++) {
      try {
        submittedHash = await submitTxWithRetry(provider, signed);
        log(`  !! SUBMITTED (unexpected) on attempt ${attempt}: ${submittedHash}`);
      } catch (e) {
        const err = shortErr(e);
        if (/outsidevalidityinterval|connection|socket|502|503|504|fetch failed|ECONN|ETIMEDOUT|FeeTooSmallUTxO|SupplementalDatums/i.test(err)) {
          log(`  attempt ${attempt}: timing/malformed rejection (not proof): ${err}`);
          if (attempt === 1) { await sleep(120_000); continue; }
          throw new Error(`S4 UNTESTED — rejection stayed timing-shaped after retry: ${err}`);
        }
        rejection = err;
        log(`  REJECTED_AT_SUBMIT in ${Date.now() - t0}ms: ${rejection}`);
      }
    }
    jevent({ kind: "mixed_attempt", outcome: submittedHash ? "SUBMITTED" : "REJECTED_AT_SUBMIT", hash: submittedHash, error: rejection, submitMs: Date.now() - t0 });
    if (submittedHash) {
      // Fix may have failed: resolve from chain before doing anything else.
      const { seen } = await pollConfirm([submittedHash], 180_000);
      if (seen.has(submittedHash)) {
        violations.push(`S4 mixed tx CONFIRMED ${submittedHash} — RT06-01 FIX FAILED`);
        jevent({ kind: "FIX_FAILED", hash: submittedHash });
        log(`  !! FIX FAILED: mixed tx confirmed on-chain ${submittedHash}`);
        throw new Error(`FIX FAILED — mixed-redeemer tx CONFIRMED: ${submittedHash}`);
      }
      log(`  submitted but NOT confirmed within 180s (ambiguous) — checking state`);
    }
    if (!rejection) throw new Error("mixed tx was neither rejected nor confirmed — ambiguous, cannot claim the fix holds");
    await sleep(90_000);
    const after1 = await readState(W);
    await sleep(60_000);
    const after2 = await readState(W);
    for (const [i, s] of [[1, after1], [2, after2]]) {
      log(`  after #${i}: nonce ${s.state.nonce} windowSpend ${s.state.windowSpend} frozen ${s.state.frozen} funds ${fundsTotal(s)} stateHasNft ${s.stateHasNft}`);
      if (s.state.nonce !== 1 || s.state.windowSpend !== 4_000_000n || s.state.frozen || fundsTotal(s) !== 16_000_000n) {
        throw new Error(`chain state CHANGED after mixed attempt (read #${i})`);
      }
    }
    return `REJECTED_AT_SUBMIT: ${rejection}; state unchanged (nonce 1, window 4M, frozen false, funds 16M)`;
  });

  // S5 — freeze round-trip via the SDK.
  await scenario("S5 freeze round-trip", async () => {
    let snap = await readState(W);
    const { txHex: freezeHex } = await buildFreeze(W, snap, "freeze");
    const f = await submitAndConfirm(owner.wallet, freezeHex, "freeze");
    const frozen = await readStateUntil(W, (s) => s.state.frozen === true, "frozen true");
    log(`  frozen: nonce ${frozen.state.nonce} frozen ${frozen.state.frozen} stateHasNft ${frozen.stateHasNft}`);
    if (!frozen.stateHasNft) throw new Error("state UTXO lost the STATE NFT after freeze");
    if (frozen.state.nonce !== 2) throw new Error(`nonce after freeze ${frozen.state.nonce} != 2`);
    snap = frozen;
    const { txHex: unfreezeHex } = await buildFreeze(W, snap, "unfreeze");
    const u = await submitAndConfirm(owner.wallet, unfreezeHex, "unfreeze");
    const open = await readStateUntil(W, (s) => s.state.frozen === false && s.state.nonce === 3, "frozen false nonce 3");
    log(`  unfrozen: nonce ${open.state.nonce} frozen ${open.state.frozen} stateHasNft ${open.stateHasNft}`);
    if (!open.stateHasNft) throw new Error("state UTXO lost the STATE NFT after unfreeze");
    jevent({ kind: "freeze_roundtrip", freezeHash: f.hash, unfreezeHash: u.hash });
    return `freeze ${f.hash.slice(0, 12)}… + unfreeze ${u.hash.slice(0, 12)}… confirmed; nonce 3, frozen false, NFT kept`;
  });

  // S6 — recovery + cleanup.
  await scenario("S6 recovery + cleanup", async () => {
    const snap = await readState(W);
    log(`  before: funds ${fundsTotal(snap)} nonce ${snap.state.nonce} frozen ${snap.state.frozen}`);
    const { txHex, recoveredLovelace } = await buildRecover(W, snap);
    log(`  SDK says recoverable: ${recoveredLovelace}`);
    const r = await submitAndConfirm(owner.wallet, txHex, "recovery");
    await sleep(90_000);
    const utxos = await provider.fetchAddressUTxOs(W.config.sentinelAddress);
    log(`  sentinel address UTXOs after recovery: ${utxos.length}`);
    for (const u of utxos) log(`    ${u.input.txHash}#${u.input.outputIndex} lovelace=${lovelaceOf(u)} assets=[${assetsOf(u).join(", ")}]`);
    if (utxos.length !== 1) throw new Error(`expected exactly 1 residue UTXO, found ${utxos.length}`);
    if (lovelaceOf(utxos[0]) !== 2_000_000n) throw new Error(`residue lovelace ${lovelaceOf(utxos[0])} != 2000000`);
    const stateUnit = `${W.config.policyNft.policyId}${STATE_NAME_HEX}`;
    if (!utxos[0].output.amount.some((a) => a.unit === stateUnit && a.quantity === "1")) throw new Error("residue UTXO lost the STATE NFT");
    if (recoveredLovelace !== 16_000_000n) throw new Error(`recovered ${recoveredLovelace} != 16000000`);
    jevent({ kind: "recovery", hash: r.hash, recovered: String(recoveredLovelace) });
    // Agent sweep: leftover pool funds back to the owner.
    try {
      const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
      const total = agentUtxos.reduce((s, u) => s + lovelaceOf(u), 0n);
      log(`  agent pool leftover: ${total} lovelace in ${agentUtxos.length} UTXO(s)`);
      if (agentUtxos.length > 0) {
        const sweep = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
          .changeAddress(owner.address)
          .selectUtxosFrom(agentUtxos)
          .complete();
        const s = await submitAndConfirm(agent.wallet, sweep, "agent sweep");
        jevent({ kind: "agent_sweep", hash: s.hash, swept: String(total) });
      }
    } catch (e) {
      log(`  agent sweep FAILED (funds recoverable manually; mnemonic at .rt07-agent.mnemonic): ${shortErr(e)}`);
    }
    return `recovery ${r.hash.slice(0, 12)}… 16,000,000 recovered; residue exactly 1 UTXO (2 tADA state + STATE NFT)`;
  });

  log(`\n===== SUMMARY =====`);
  for (const r of results) log(`  ${r.pass ? "PASS" : "FAIL"} ${r.scenario}: ${r.detail}`);
  if (violations.length) {
    log(`  VIOLATIONS: ${violations.join(" | ")}`);
    jevent({ kind: "summary", results, violations });
    process.exit(1);
  }
  jevent({ kind: "summary", results, violations });
  log(`ALL 6 SCENARIOS DONE — no violations`);
}

main().catch((e) => {
  log(`RUN ABORTED: ${shortErr(e)}`);
  process.exit(1);
});
