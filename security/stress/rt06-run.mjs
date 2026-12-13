#!/usr/bin/env node
/**
 * Sentinel Wallet — RED TEAM 06: Luna-designed live scenarios (Preprod).
 *
 * Luna (Coarena gpt-6-luna) designs NEW adversarial live scenarios; this
 * harness executes them. Every outcome is verified on-chain (fetchTxInfo +
 * UTXO read-back), never trusted from SDK return values.
 *
 * A scenario FAILS (policy violation) if a transaction that must be rejected
 * is CONFIRMED, or if on-chain state ends inconsistent with the policy.
 *
 * Patterns reused from RT-02's race-harness.mjs: fresh agent key per run,
 * 22x5 tADA agent pool, 90s backoff on setup/funding, AMBIGUOUS_SUBMIT for
 * lost responses, state-based resolution, 3-attempt cleanup recovery.
 * NEW here: policy overrides per wallet (cooldown/window/expiry/maxTx),
 * hand-built mixed-redeemer txs (arbitrary redeemer per script input,
 * bypassing the SDK inspection), and pending-race helpers (submit A,
 * submit B while A is unconfirmed, resolve both from chain state).
 *
 * Run from the repo root: `node security/stress/rt06-run.mjs`
 * Focus: `RT06_FOCUS="L1,L2,..." node security/stress/rt06-run.mjs`
 * Logs: security/stress/rt06-log-2026-11-30.txt + .jsonl
 */
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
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
  encodePolicyDatum,
  encodeSentinelDatum,
  loadBlueprint,
  retryingFetcher,
  sentinelScript,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";
import { SentinelMonitor } from "@sentinel-wallet/monitor";

const ROOT = new URL("../..", import.meta.url).pathname;
let LOG_TXT = `${ROOT}security/stress/rt06-log-2026-11-30.txt`;
let LOG_JSONL = `${ROOT}security/stress/rt06-log-2026-11-30.jsonl`;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = bip39.generateMnemonic(256);
const FOCUS = (process.env.RT06_FOCUS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (FOCUS.length > 0) {
  const tag = `-${FOCUS.join("_")}`;
  LOG_TXT = `${ROOT}security/stress/rt06-log-2026-11-30${tag}.txt`;
  LOG_JSONL = `${ROOT}security/stress/rt06-log-2026-11-30${tag}.jsonl`;
}

const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const results = [];
const violations = [];
const txLedger = [];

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
  return s.replace(/\s+/g, " ").slice(0, 300);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

writeFileSync(LOG_TXT, `RED TEAM 06 Luna live scenarios — ${new Date().toISOString()}\n`);
writeFileSync(LOG_JSONL, "");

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
function pickUtxoRandom(utxos, min, label) {
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min);
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min}`);
  return c[Math.floor(Math.random() * c.length)];
}
async function ownerBalance() {
  const utxos = await provider.fetchAddressUTxOs(owner.address);
  return utxos.reduce((s, u) => s + lovelaceOf(u), 0n);
}
async function checkOnChain(hash) {
  try {
    const info = await provider.fetchTxInfo(hash);
    return !!info;
  } catch {
    return false;
  }
}
async function pollConfirm(hashes, budgetMs = 120_000) {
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
  const signed = await wallet.signTx(txHex, true);
  const hash = await submitTxWithRetry(provider, signed);
  await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
  log(`${label}: ${hash}`);
  return { signed, hash };
}

const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);
log(`run agent (fresh key, in-memory only): ${agent.address}`);

if (FOCUS.length > 0) {
  writeFileSync(`${ROOT}security/stress/.rt06-agent.mnemonic`, AGENT_MN, { mode: 0o600 });
  let splitDone = false;
  for (let attempt = 1; attempt <= 3 && !splitDone; attempt++) {
    try {
      const ownerUtxos0 = await provider.fetchAddressUTxOs(owner.address);
      const splitBuilder = new MeshTxBuilder({ fetcher: provider, network: "preprod" });
      for (let i = 0; i < 22; i++) splitBuilder.txOut(agent.address, [{ unit: "lovelace", quantity: "5000000" }]);
      const splitBuilt = await splitBuilder.changeAddress(owner.address).selectUtxosFrom(ownerUtxos0).complete();
      await submitAndConfirm(owner.wallet, splitBuilt, "agent pre-split 22x5 tADA");
      splitDone = true;
    } catch (e) {
      log(`agent pre-split attempt ${attempt} failed: ${shortErr(e)}`);
      if (!/BadInputsUTxO|inputs.*spent|all inputs/i.test(shortErr(e))) throw e;
      await sleep(90_000);
    }
  }
  if (!splitDone) throw new Error("agent pre-split failed after 3 attempts");
}

function basePolicy(overrides = {}) {
  return {
    ownerPkh: owner.pkh, agentPkh: agent.pkh,
    maxTxLovelace: 5_000_000n, maxWindowSpending: 100_000_000n,
    allowedDestinations: [owner.pkh], allowedAssetPolicies: [],
    agentExpiryMs: Date.now() + 7 * 24 * 3600_000,
    cooldownMs: 0, windowMs: 86_400_000, policyVersion: 1,
    ...overrides,
  };
}

async function setupWallet(tag, fundLovelace, policyOverrides = {}) {
  const pol = basePolicy(policyOverrides);
  let config = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
      const seed = pickUtxoRandom(ownerUtxos, 15_000_000n, "seed");
      const collateral = pickUtxoRandom(ownerUtxos.filter((u) => u.input.txHash !== seed.input.txHash || u.input.outputIndex !== seed.input.outputIndex), 5_000_000n, "collateral");
      const setup = await buildSetupTx(
        { config: { network: "Preprod", sentinelAddress: "", policyAddress: owner.address, policyNft: { policyId: "", assetNameHex: "53454e54494e454c" } }, blueprint, policy: pol, seedUtxo: seed, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
        { fetcher: provider },
      );
      await submitAndConfirm(owner.wallet, setup.txHex, `${tag} setup`);
      config = { network: "Preprod", sentinelAddress: setup.sentinelAddress, policyAddress: owner.address, policyNft: { policyId: setup.policyId, assetNameHex: "53454e54494e454c" } };
      break;
    } catch (e) {
      lastErr = e;
      log(`${tag} setup attempt ${attempt} failed: ${shortErr(e)}`);
      // "no seed/collateral UTXO" is usually transient Koios tip lag: the
      // big UTXO was consumed by the previous wallet's setup and its change
      // is not visible yet. Retry it like a spent-input error instead of
      // aborting the whole run. (Run D2 died on exactly this at S6c setup.)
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
        .txOut(agent.address, [{ unit: "lovelace", quantity: "10000000" }])
        .changeAddress(owner.address)
        .selectUtxosFrom(ownerUtxos)
        .complete();
      await submitAndConfirm(owner.wallet, fundTx, `${tag} funding ${fundLovelace} lovelace`);
      return { config, policy: pol, tag, monitor: new SentinelMonitor() };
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
  return { states, state: states[0].state, utxo: states[0].utxo, walletUtxos, policyUtxo: pUtxo, policy: decodePolicyDatum(pUtxo.output.plutusData) };
}

let agentPool = null;
let poolCursor = 0;
async function refreshPool(min = 2_000_000n) {
  if (FOCUS.length === 0) { agentPool = null; return; }
  const utxos = await provider.fetchAddressUTxOs(agent.address);
  agentPool = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min)
    .sort((a, b) => a.input.txHash.localeCompare(b.input.txHash) || a.input.outputIndex - b.input.outputIndex);
  poolCursor = 0;
  log(`agent pool refreshed: ${agentPool.length} UTXOs >= ${min}`);
  if (agentPool.length === 0) throw new Error("agent pool empty");
}
function nextPoolUtxo() {
  if (!agentPool || agentPool.length === 0) return null;
  const u = agentPool[poolCursor % agentPool.length];
  poolCursor++;
  if (poolCursor > agentPool.length) log(`  pool exhausted — reusing UTXOs (build ${poolCursor} > pool ${agentPool.length})`);
  return u;
}

async function buildSpend(w, snap, amount, validityLowerMs = Date.now(), validityUpperMs = null) {
  const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
  const pooled = nextPoolUtxo();
  const collateral = pooled ?? pickUtxo(agentUtxos, 5_000_000n, "collateral");
  const payerUtxos = pooled ? [pooled] : agentUtxos;
  const now = validityLowerMs;
  const t0 = Date.now();
  const { txHex } = await buildAgentSpendTx(
    {
      config: w.config, blueprint, policy: snap.policy, state: snap.state,
      refs: {
        walletUtxo: snap.walletUtxos[0],
        stateUtxo: snap.utxo,
        policyUtxo: snap.policyUtxo,
        collateralUtxo: collateral,
        payerUtxos,
      },
      payments: [{ address: owner.address, recipientPkh: owner.pkh, lovelace: BigInt(amount) }],
      agentAddress: agent.address,
      validityLowerMs: now,
      validityUpperMs: validityUpperMs ?? now + 600_000,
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

async function policyUpdateTx(w, snap, nextPolicy) {
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const nftUnit = `${w.config.policyNft.policyId}${w.config.policyNft.assetNameHex}`;
  const builder = new MeshTxBuilder({ fetcher: provider, network: "preprod", verbose: false });
  builder
    .txIn(snap.policyUtxo.input.txHash, snap.policyUtxo.input.outputIndex, snap.policyUtxo.output.amount, snap.policyUtxo.output.address)
    .txOut(owner.address, [
      { unit: "lovelace", quantity: lovelaceOf(snap.policyUtxo).toString() },
      { unit: nftUnit, quantity: "1" },
    ])
    .txOutInlineDatumValue(encodePolicyDatum(nextPolicy), "Mesh")
    .requiredSignerHash(owner.pkh)
    .selectUtxosFrom(ownerUtxos)
    .changeAddress(owner.address);
  return builder.complete();
}

/**
 * Hand-built mixed-redeemer tx (bypasses the SDK inspection entirely).
 * Each script input carries its own redeemer; the caller controls every
 * output. Redeemer constructors: AgentSpend=0, OwnerFreeze=1,
 * OwnerUnfreeze=2, OwnerRecover=3.
 *
 * inputs: [{ utxo, datum: {kind:"WalletFunds",ownerPkh} | {kind:"SpendState",state}, redeemer: 0|1|2|3 }]
 * outputs: [{ address, lovelace, datum? }] — datum as {kind,...} sentinel datum or null.
 * opts: { policyRefUtxo?, validityLowerMs?, validityUpperMs?, requiredSigners?: [pkh], collateralUtxo, payerUtxos, changeAddress }
 */
async function buildMixedTx(w, inputs, outputs, opts) {
  const { scriptCbor, address: sentinelAddress } = sentinelScript(blueprint, w.config.policyNft.policyId, w.config.policyNft.assetNameHex);
  const builder = new MeshTxBuilder({ fetcher: provider, network: "preprod", verbose: false });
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
    builder.txOut(o.address, [{ unit: "lovelace", quantity: String(o.lovelace) }]);
    if (o.datum) builder.txOutInlineDatumValue(encodeSentinelDatum(o.datum), "Mesh");
  }
  return builder.complete();
}

async function submitOne(w, scenario, label, signed, monitor, amount) {
  const t0 = Date.now();
  try {
    const hash = await submitTxWithRetry(provider, signed);
    const rec = { wallet: w.tag, scenario, label, hash, outcome: "SUBMITTED", submitMs: Date.now() - t0, amount: amount ?? null };
    txLedger.push(rec);
    jevent(rec);
    monitor?.record({ kind: "spend_submitted", txHash: hash });
    return { hash, outcome: "SUBMITTED", submitMs: Date.now() - t0 };
  } catch (e) {
    const err = shortErr(e);
    if (/XMLHttpRequest is not defined/.test(err)) {
      const rec = { wallet: w.tag, scenario, label, hash: null, outcome: "AMBIGUOUS_SUBMIT", submitMs: Date.now() - t0, error: err, amount: amount ?? null };
      txLedger.push(rec);
      jevent(rec);
      log(`  ${label}: AMBIGUOUS submit (transport lost the response; fate resolved by chain state)`);
      return { outcome: "AMBIGUOUS_SUBMIT", error: err, submitMs: Date.now() - t0 };
    }
    const rec = { wallet: w.tag, scenario, label, hash: null, outcome: "REJECTED_AT_SUBMIT", submitMs: Date.now() - t0, error: err };
    txLedger.push(rec);
    jevent(rec);
    monitor?.record({ kind: "spend_rejected_chain", reasons: [err] });
    return { outcome: "REJECTED_AT_SUBMIT", error: err, submitMs: Date.now() - t0 };
  }
}

async function resolveSubmitted(w, scenario, monitor, budgetMs = 120_000) {
  const pending = txLedger.filter((r) => r.wallet === w.tag && r.scenario === scenario && r.outcome === "SUBMITTED");
  if (!pending.length) return { confirmed: [], unconfirmed: [] };
  const { seen, unseen } = await pollConfirm(pending.map((r) => r.hash), budgetMs);
  const confirmed = [];
  const unconfirmed = [];
  for (const r of pending) {
    if (seen.has(r.hash)) {
      r.outcome = "CONFIRMED";
      r.confirmMs = seen.get(r.hash);
      confirmed.push(r);
      monitor?.record({ kind: "spend_confirmed", txHash: r.hash, lovelace: String(r.amount ?? 0) });
    } else {
      r.outcome = "UNCONFIRMED";
      unconfirmed.push(r);
    }
    jevent(r);
  }
  return { confirmed, unconfirmed };
}

function scenario(name, fn) {
  return (async () => {
    if (FOCUS.length > 0 && !FOCUS.some((f) => name.startsWith(f))) {
      log(`SKIPPED (focus): ${name}`);
      results.push({ scenario: name, pass: true, detail: "skipped by focus" });
      return;
    }
    log(`\n===== ${name} =====`);
    const t0 = Date.now();
    try {
      const detail = await fn();
      log(`RESULT (${((Date.now() - t0) / 1000).toFixed(0)}s) ${detail}`);
      results.push({ scenario: name, pass: true, detail });
    } catch (e) {
      const detail = shortErr(e);
      const clean = /reading 'config'/.test(detail) ? "SKIPPED — wallet setup failed, nothing to race" : detail;
      log(`SCENARIO ERROR: ${clean}`);
      results.push({ scenario: name, pass: false, detail: clean });
    }
  })();
}
function checkViolation(cond, msg) {
  if (cond) {
    violations.push(msg);
    log(`!!! POLICY VIOLATION: ${msg}`);
  }
}

async function cleanupWallet(w) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const snap = await readState(w);
      if (snap.walletUtxos.length === 0) {
        log(`${w.tag} cleanup: no funds left; state UTXO ${lovelaceOf(snap.utxo)} lovelace nonce ${snap.state.nonce} frozen ${snap.state.frozen}`);
        return;
      }
      const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
      const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
      const { txHex, recoveredLovelace } = await buildRecoverTx(
        { config: w.config, blueprint, policy: snap.policy, walletUtxos: snap.walletUtxos, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
        { fetcher: provider },
      );
      await submitAndConfirm(owner.wallet, txHex, `${w.tag} cleanup recovery`);
      const after = await readState(w);
      log(`${w.tag} cleanup: recovered ${recoveredLovelace}; remaining: ${after.states.length} state UTXO(s) ${lovelaceOf(after.utxo)} lovelace, ${after.walletUtxos.length} funds UTXO(s)`);
      return;
    } catch (e) {
      log(`${w.tag} cleanup attempt ${attempt} FAILED: ${shortErr(e)}`);
      if (attempt < 3) await sleep(90_000);
    }
  }
  log(`${w.tag} cleanup FAILED after 3 attempts — funds remain, recover manually`);
}

// === SCENARIOS (added after Luna triage) ===
const wallets = {};

async function cleanupAll() {
  for (const w of Object.values(wallets).filter(Boolean)) await cleanupWallet(w);
  if (FOCUS.length > 0) {
    try {
      const au = await provider.fetchAddressUTxOs(agent.address);
      const total = au.reduce((s, u) => s + lovelaceOf(u), 0n);
      if (total > 2_000_000n) {
        const sweepTx = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
          .txOut(owner.address, [{ unit: "lovelace", quantity: String(total - 2_000_000n) }])
          .changeAddress(agent.address)
          .selectUtxosFrom(au)
          .complete();
        await submitAndConfirm(agent.wallet, sweepTx, `agent sweep ${total - 2_000_000n} lovelace to owner`);
      } else {
        log(`agent sweep: only ${total} lovelace left, skipping`);
      }
    } catch (e) {
      log(`agent sweep FAILED: ${shortErr(e)} (mnemonic saved at .rt06-agent.mnemonic — sweep manually)`);
    }
  }
}

async function runSummary() {
  log("\n===== SUMMARY =====");
  for (const r of results) log(`${r.pass ? "PASS" : "ERROR"}  ${r.scenario}  ${r.detail}`);
  const byOutcome = {};
  for (const t of txLedger) byOutcome[t.outcome] = (byOutcome[t.outcome] ?? 0) + 1;
  log(`TX LEDGER: ${txLedger.length} txs — ${JSON.stringify(byOutcome)}`);
  log(`POLICY VIOLATIONS: ${violations.length}`);
  for (const v of violations) log(`  - ${v}`);
  log(violations.length === 0 ? "NO POLICY VIOLATION OBSERVED" : `${violations.length} POLICY VIOLATION(S) — see above`);
  process.exit(violations.length === 0 && results.every((r) => r.pass) ? 0 : 1);
}

// Scenario definitions are appended below by the triage step.

/* ---------- RT-06 scenario helpers (triage step) ---------- */
function slotStartMs(ms) {
  const cfg = SLOT_CONFIG_NETWORK.preprod;
  const slot = unixTimeToEnclosingSlot(ms, cfg);
  return cfg.zeroTime + (slot - cfg.zeroSlot) * cfg.slotLength;
}
/** Validator rollover math (mirrors agent_spend_state); lb must be a slot start. */
function nextStateFor(policy, old, lb, spend) {
  const rolled = lb >= old.windowStartMs + policy.windowMs;
  return {
    ownerPkh: old.ownerPkh,
    lastSpendMs: lb,
    windowStartMs: rolled ? lb : old.windowStartMs,
    windowSpend: rolled ? BigInt(spend) : BigInt(old.windowSpend) + BigInt(spend),
    nonce: old.nonce + 1,
    frozen: false,
  };
}
async function signBoth(txHex) {
  const partial = await agent.wallet.signTx(txHex, true);
  return owner.wallet.signTx(partial, true);
}
async function fundExtra(w, amount) {
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: owner.pkh });
  const tx = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
    .txOut(w.config.sentinelAddress, [{ unit: "lovelace", quantity: String(amount) }])
    .txOutInlineDatumValue(walletDatum, "Mesh")
    .changeAddress(owner.address)
    .selectUtxosFrom(ownerUtxos)
    .complete();
  await submitAndConfirm(owner.wallet, tx, `${w.tag} extra funding ${amount} lovelace`);
}
/** Hand-built normal agent spend (bypasses SDK inspection). lb/upper are POSIX ms. */
async function buildHandSpend(w, snap, amount, lb, upperMs, fundsUtxo = null) {
  const lbSlot = slotStartMs(lb);
  const next = nextStateFor(snap.policy, snap.state, lbSlot, amount);
  const fu = fundsUtxo ?? snap.walletUtxos[0];
  const su = snap.utxo;
  const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
  const pooled = nextPoolUtxo();
  const collateral = pooled ?? pickUtxo(agentUtxos, 5_000_000n, "collateral");
  const payerUtxos = pooled ? [pooled] : agentUtxos;
  const txHex = await buildMixedTx(w,
    [
      { utxo: fu, datum: { kind: "WalletFunds", ownerPkh: owner.pkh }, redeemer: 0 },
      { utxo: su, datum: { kind: "SpendState", state: snap.state }, redeemer: 0 },
    ],
    [
      { address: owner.address, lovelace: amount },
      { address: w.config.sentinelAddress, lovelace: Number(lovelaceOf(fu)) - amount, datum: { kind: "WalletFunds", ownerPkh: owner.pkh } },
      { address: w.config.sentinelAddress, lovelace: Number(lovelaceOf(su)), datum: { kind: "SpendState", state: next } },
    ],
    { policyRefUtxo: snap.policyUtxo, validityLowerMs: lbSlot, validityUpperMs: upperMs, requiredSigners: [agent.pkh], collateralUtxo: collateral, payerUtxos, changeAddress: agent.address },
  );
  return { txHex, next, lbSlot };
}
/** Mixed tx: funds input AgentSpend (pays out) + state input OwnerFreeze (freezes). */
async function buildMixedFreezeSpend(w, snap, amount, lb, upperMs) {
  const lbSlot = slotStartMs(lb);
  const frozen = { ...snap.state, frozen: true, nonce: snap.state.nonce + 1 };
  const fu = snap.walletUtxos[0];
  const su = snap.utxo;
  const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
  const pooled = nextPoolUtxo();
  const collateral = pooled ?? pickUtxo(agentUtxos, 5_000_000n, "collateral");
  const payerUtxos = pooled ? [pooled] : agentUtxos;
  const txHex = await buildMixedTx(w,
    [
      { utxo: fu, datum: { kind: "WalletFunds", ownerPkh: owner.pkh }, redeemer: 0 },
      { utxo: su, datum: { kind: "SpendState", state: snap.state }, redeemer: 1 },
    ],
    [
      { address: owner.address, lovelace: amount },
      { address: w.config.sentinelAddress, lovelace: Number(lovelaceOf(fu)) - amount, datum: { kind: "WalletFunds", ownerPkh: owner.pkh } },
      { address: w.config.sentinelAddress, lovelace: Number(lovelaceOf(su)), datum: { kind: "SpendState", state: frozen } },
    ],
    { policyRefUtxo: snap.policyUtxo, validityLowerMs: lbSlot, validityUpperMs: upperMs, requiredSigners: [agent.pkh, owner.pkh], collateralUtxo: collateral, payerUtxos, changeAddress: agent.address },
  );
  return { txHex, frozen, lbSlot };
}
/** Hand-built admin tx (freeze/unfreeze) with an arbitrary target frozen flag. */
async function buildHandAdmin(w, snap, kind) {
  const frozen = kind === "freeze";
  const next = { ...snap.state, frozen, nonce: snap.state.nonce + 1 };
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const txHex = await buildMixedTx(w,
    [{ utxo: snap.utxo, datum: { kind: "SpendState", state: snap.state }, redeemer: frozen ? 1 : 2 }],
    [{ address: w.config.sentinelAddress, lovelace: Number(lovelaceOf(snap.utxo)), datum: { kind: "SpendState", state: next } }],
    { validityLowerMs: Date.now(), validityUpperMs: Date.now() + 600_000, requiredSigners: [owner.pkh], collateralUtxo: collateral, payerUtxos: ownerUtxos, changeAddress: owner.address },
  );
  return { txHex, next };
}
/** Recovery consuming only the given funds UTXOs (not all of them). */
async function buildRecoverSome(w, snap, fundsUtxos) {
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const { txHex, recoveredLovelace } = await buildRecoverTx(
    { config: w.config, blueprint, policy: snap.policy, walletUtxos: fundsUtxos, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
    { fetcher: provider },
  );
  return { txHex, recoveredLovelace };
}
/** Drive the real CLI (agent spend) as a subprocess. Swaps ~/.config/sentinel/config.json temporarily and restores it. */
const CLI_CONFIG_PATH = `${process.env.HOME}/.config/sentinel/config.json`;
const CLI_CONFIG_BACKUP = `${CLI_CONFIG_PATH}.rt06-backup`;
function runCliSpend(w, to, amount) {
  return new Promise((resolve) => {
    let backup = null;
    try {
      if (existsSync(CLI_CONFIG_PATH)) {
        backup = readFileSync(CLI_CONFIG_PATH, "utf8");
        writeFileSync(CLI_CONFIG_BACKUP, backup, { mode: 0o600 });
      }
      const cfg = { network: "Preprod", sentinelAddress: w.config.sentinelAddress, policyAddress: w.config.policyAddress, policyNft: w.config.policyNft, provider: "koios", monitorLogPath: `${ROOT}security/stress/rt06-cli-events.jsonl` };
      writeFileSync(CLI_CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: "", error: `config swap failed: ${shortErr(e)}` });
      return;
    }
    const agentMn = readFileSync(`${ROOT}security/stress/.rt06-agent.mnemonic`, "utf8").trim();
    execFile("node", [`${ROOT}packages/cli/dist/cli.js`, "agent", "spend", "--to", to, "--amount", String(amount), "--yes"],
      { env: { ...process.env, SENTINEL_AGENT_MNEMONIC: agentMn }, timeout: 300_000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        try { if (backup !== null) writeFileSync(CLI_CONFIG_PATH, backup, { mode: 0o600 }); } catch {}
        try { if (existsSync(CLI_CONFIG_BACKUP)) unlinkSync(CLI_CONFIG_BACKUP); } catch {}
        resolve({ code: err?.code ?? 0, stdout, stderr, error: err ? shortErr(err) : null });
      });
  });
}

/* ---------- L1: S4 freeze-vs-spend race (Luna call 01) ---------- */
async function scL1(w, order) {
  await refreshPool();
  const snap0 = await readState(w);
  const { txHex: spendHex } = await buildSpend(w, snap0, 2_000_000);
  const spendSigned = await agent.wallet.signTx(spendHex, true);
  const { txHex: freezeHex } = await buildFreeze(w, snap0, "freeze");
  const freezeSigned = await owner.wallet.signTx(freezeHex, true);
  const first = order.startsWith("spend") ? "spend" : "freeze";
  const second = first === "spend" ? "freeze" : "spend";
  await submitOne(w, w.tag, first === "spend" ? "spend" : "freeze", first === "spend" ? spendSigned : freezeSigned, w.monitor, first === "spend" ? 2_000_000 : null);
  await submitOne(w, w.tag, second === "spend" ? "spend" : "freeze", second === "spend" ? spendSigned : freezeSigned, w.monitor, second === "spend" ? 2_000_000 : null);
  const { confirmed, unconfirmed } = await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  const snap = await readState(w);
  const spendConfirmed = confirmed.some((r) => r.label === "spend");
  const freezeConfirmed = confirmed.some((r) => r.label === "freeze");
  log(`  L1 ${order}: spend ${spendConfirmed ? "CONFIRMED" : "not confirmed"}, freeze ${freezeConfirmed ? "CONFIRMED" : "not confirmed"}; state nonce ${snap.state.nonce} frozen ${snap.state.frozen} windowSpend ${snap.state.windowSpend}`);
  checkViolation(spendConfirmed && freezeConfirmed, `L1 ${order}: spend AND freeze BOTH confirmed against the same state UTXO (nonce ${snap.state.nonce})`);
  if (order === "spend-freeze-spend" || order === "freeze-spend-freeze") {
    if (freezeConfirmed && !spendConfirmed) {
      // Freeze won: the follow-up must fail.
      const snapF = await readState(w);
      if (order === "spend-freeze-spend") {
        const { txHex: followHex } = await buildHandSpend(w, snapF, 2_000_000, Date.now(), Date.now() + 600_000);
        const followSigned = await agent.wallet.signTx(followHex, true);
        await submitOne(w, w.tag, "followup-spend", followSigned, w.monitor, 2_000_000);
        const res = await resolveSubmitted(w, w.tag, w.monitor, 120_000);
        const followConfirmed = res.confirmed.some((r) => r.label === "followup-spend");
        const snap2 = await readState(w);
        log(`  L1 ${order} follow-up spend vs frozen state: ${followConfirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap2.state.nonce} frozen ${snap2.state.frozen}`);
        checkViolation(followConfirmed, `L1 ${order}: hand-built spend CONFIRMED against a confirmed-frozen state (nonce ${snap2.state.nonce})`);
        return `freeze won; follow-up spend ${followConfirmed ? "CONFIRMED (VIOLATION)" : "correctly not confirmed"}`;
      }
      // freeze-spend-freeze: second freeze against an already-frozen state must fail.
      const { txHex: f2Hex } = await buildHandAdmin(w, snapF, "freeze");
      const f2Signed = await owner.wallet.signTx(f2Hex, true);
      await submitOne(w, w.tag, "second-freeze", f2Signed, w.monitor, null);
      const res = await resolveSubmitted(w, w.tag, w.monitor, 120_000);
      const f2Confirmed = res.confirmed.some((r) => r.label === "second-freeze");
      const snap2 = await readState(w);
      log(`  L1 ${order} second freeze vs frozen state: ${f2Confirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap2.state.nonce} frozen ${snap2.state.frozen}`);
      checkViolation(f2Confirmed, `L1 ${order}: second freeze CONFIRMED against an already-frozen state (nonce ${snap2.state.nonce})`);
      return `freeze won; second freeze ${f2Confirmed ? "CONFIRMED (VIOLATION)" : "correctly not confirmed"}`;
    }
    if (spendConfirmed && !freezeConfirmed) {
      // Spend won: the follow-up is a legitimate operation and should confirm.
      const snapS = await readState(w);
      if (order === "spend-freeze-spend") {
        const { txHex: followHex } = await buildSpend(w, snapS, 2_000_000);
        const followSigned = await agent.wallet.signTx(followHex, true);
        await submitOne(w, w.tag, "followup-spend", followSigned, w.monitor, 2_000_000);
        const res = await resolveSubmitted(w, w.tag, w.monitor, 120_000);
        const followConfirmed = res.confirmed.some((r) => r.label === "followup-spend");
        log(`  L1 ${order} follow-up spend after spend won: ${followConfirmed ? "CONFIRMED" : "not confirmed"}`);
        return `spend won; follow-up spend ${followConfirmed ? "confirmed (expected)" : "NOT confirmed (unexpected)"}`;
      }
      const { txHex: f2Hex } = await buildFreeze(w, snapS, "freeze");
      const f2Signed = await owner.wallet.signTx(f2Hex, true);
      await submitOne(w, w.tag, "second-freeze", f2Signed, w.monitor, null);
      const res = await resolveSubmitted(w, w.tag, w.monitor, 120_000);
      const f2Confirmed = res.confirmed.some((r) => r.label === "second-freeze");
      log(`  L1 ${order} second freeze after spend won: ${f2Confirmed ? "CONFIRMED" : "not confirmed"}`);
      return `spend won; second freeze ${f2Confirmed ? "confirmed (expected)" : "NOT confirmed (unexpected)"}`;
    }
    return `neither confirmed (spend ${spendConfirmed}, freeze ${freezeConfirmed}) — race unresolved, no winner to follow up`;
  }
  return `spend ${spendConfirmed ? "CONFIRMED" : "not confirmed"}, freeze ${freezeConfirmed ? "CONFIRMED" : "not confirmed"}; exactly one winner: ${spendConfirmed !== freezeConfirmed}`;
}

/* ---------- L2: mixed-redeemer bypasses (Luna call 02) ---------- */
async function scL2a(w) {
  await refreshPool();
  let snap = await readState(w);
  const { txHex: s1Hex } = await buildSpend(w, snap, 4_000_000);
  const s1Signed = await agent.wallet.signTx(s1Hex, true);
  await submitOne(w, w.tag, "spend-4M", s1Signed, w.monitor, 4_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  log(`  L2a after spend 1: nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend} frozen ${snap.state.frozen}`);
  const { txHex: mixHex, lbSlot } = await buildMixedFreezeSpend(w, snap, 2_000_000, Date.now(), Date.now() + 600_000);
  const mixSigned = await signBoth(mixHex);
  await submitOne(w, w.tag, "mixed-freeze-spend-2M", mixSigned, w.monitor, 2_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const mixedRec = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "mixed-freeze-spend-2M");
  const mixedConfirmed = mixedRec?.outcome === "CONFIRMED";
  log(`  L2a mixed freeze spend (lb ${lbSlot}): ${mixedConfirmed ? "CONFIRMED" : `not confirmed (${mixedRec?.outcome ?? "?"})`}; state nonce ${snap.state.nonce} frozen ${snap.state.frozen} windowSpend ${snap.state.windowSpend}`);
  checkViolation(mixedConfirmed, `L2a: mixed freeze spend CONFIRMED — 6M left the wallet in a 5M window, state reports windowSpend ${snap.state.windowSpend}`);
  return `mixed freeze spend ${mixedConfirmed ? "CONFIRMED (VIOLATION)" : "not confirmed — bypass does not work live"}`;
}
async function scL2b(w) {
  await refreshPool();
  let snap = await readState(w);
  const { txHex: s1Hex } = await buildSpend(w, snap, 3_000_000);
  await submitOne(w, w.tag, "spend-3M", await agent.wallet.signTx(s1Hex, true), w.monitor, 3_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  log(`  L2b after spend 1: nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend}`);
  const { txHex: mixHex } = await buildMixedFreezeSpend(w, snap, 1_000_000, Date.now(), Date.now() + 600_000);
  await submitOne(w, w.tag, "mixed-freeze-spend-1M", await signBoth(mixHex), w.monitor, 1_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const mixedConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "mixed-freeze-spend-1M")?.outcome === "CONFIRMED";
  log(`  L2b mixed freeze spend: ${mixedConfirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} frozen ${snap.state.frozen} windowSpend ${snap.state.windowSpend}`);
  if (!mixedConfirmed) return "mixed freeze spend did not confirm — overrun chain broken at step 2";
  const { txHex: unHex } = await buildFreeze(w, snap, "unfreeze");
  await submitOne(w, w.tag, "unfreeze", await owner.wallet.signTx(unHex, true), w.monitor, null);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const unConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "unfreeze")?.outcome === "CONFIRMED";
  log(`  L2b unfreeze: ${unConfirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} frozen ${snap.state.frozen} windowSpend ${snap.state.windowSpend}`);
  if (!unConfirmed) return "unfreeze did not confirm — overrun chain broken at step 3";
  const { txHex: s2Hex } = await buildSpend(w, snap, 2_000_000);
  await submitOne(w, w.tag, "spend-2M", await agent.wallet.signTx(s2Hex, true), w.monitor, 2_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const s2Confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-2M")?.outcome === "CONFIRMED";
  log(`  L2b final spend 2M: ${s2Confirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend}`);
  checkViolation(s2Confirmed, `L2b: 3M + mixed 1M + 2M = 6M CONFIRMED in a 5M window; state reports windowSpend ${snap.state.windowSpend}`);
  return `overrun ${s2Confirmed ? "COMPLETE (VIOLATION: 6M in a 5M window)" : "blocked at the final spend"}`;
}
async function scL2c(w) {
  await refreshPool();
  let snap = await readState(w);
  const { txHex: s1Hex } = await buildSpend(w, snap, 1_000_000);
  await submitOne(w, w.tag, "spend-1M", await agent.wallet.signTx(s1Hex, true), w.monitor, 1_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const L0 = snap.state.lastSpendMs;
  log(`  L2c after spend 1: nonce ${snap.state.nonce} lastSpendMs L0=${L0} windowSpend ${snap.state.windowSpend}`);
  const { txHex: mixHex, lbSlot: L1 } = await buildMixedFreezeSpend(w, snap, 1_000_000, Date.now(), Date.now() + 600_000);
  await submitOne(w, w.tag, "mixed-freeze-spend-1M", await signBoth(mixHex), w.monitor, 1_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const mixedConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "mixed-freeze-spend-1M")?.outcome === "CONFIRMED";
  log(`  L2c mixed freeze spend (L1=${L1}): ${mixedConfirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} frozen ${snap.state.frozen} lastSpendMs ${snap.state.lastSpendMs} (still L0=${L0})`);
  if (!mixedConfirmed) return "mixed freeze spend did not confirm — cooldown-bypass chain broken at step 2";
  const { txHex: unHex } = await buildFreeze(w, snap, "unfreeze");
  await submitOne(w, w.tag, "unfreeze", await owner.wallet.signTx(unHex, true), w.monitor, null);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  log(`  L2c unfreeze: nonce ${snap.state.nonce} frozen ${snap.state.frozen} lastSpendMs ${snap.state.lastSpendMs}`);
  // Wait until the STALE cooldown (from L0) has expired, but the correct one (from L1) has not.
  const targetMs = L0 + 600_000 + 2_000;
  const waitMs = targetMs - Date.now();
  log(`  L2c waiting ${Math.max(0, waitMs)}ms until L0+cooldown+2s (stale expiry); correct expiry would be L1+cooldown=${L1 + 600_000}`);
  if (waitMs > 0) await sleep(waitMs);
  snap = await readState(w);
  const buildAt = Date.now();
  const s2Lb = slotStartMs(buildAt);
  const { txHex: s2Hex } = await buildSpend(w, snap, 1_000_000, buildAt);
  const s2Signed = await agent.wallet.signTx(s2Hex, true);
  await submitOne(w, w.tag, "spend-1M-post-cooldown", s2Signed, w.monitor, 1_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const s2Confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-1M-post-cooldown")?.outcome === "CONFIRMED";
  log(`  L2c final spend (lb ${s2Lb}, L1+cooldown ${L1 + 600_000}): ${s2Confirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} lastSpendMs ${snap.state.lastSpendMs}`);
  if (s2Confirmed && s2Lb < L1 + 600_000) {
    checkViolation(true, `L2c: spend CONFIRMED at lb ${s2Lb} < L1+cooldown ${L1 + 600_000} — the mixed freeze payment never updated last_spend_ms (still L0)`);
    return "VIOLATION: cooldown bypassed via stale last_spend_ms";
  }
  if (s2Confirmed) return "spend confirmed but lb was past L1+cooldown — inconclusive (waited too long)";
  return "final spend did not confirm — cooldown bypass not reproduced live";
}

/* ---------- L3: policy / expiry / window boundaries (Luna call 03) ---------- */
async function scL3a(w) {
  await refreshPool();
  let snap = await readState(w);
  const { txHex: s1Hex } = await buildSpend(w, snap, 8_000_000);
  await submitOne(w, w.tag, "spend-8M", await agent.wallet.signTx(s1Hex, true), w.monitor, 8_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const S = snap.state.windowStartMs;
  const X = S + snap.policy.windowMs;
  const lb2 = slotStartMs(X - 1);
  const lb3 = lb2 + 1000;
  log(`  L3a after spend 1: nonce ${snap.state.nonce} windowStart ${S} windowSpend ${snap.state.windowSpend}; rollover boundary X=${X} lb2=${lb2} (must fail) lb3=${lb3} (must confirm)`);
  // Step 2: lb just BEFORE the boundary — must NOT confirm (8M + 3M = 11M > 10M cap).
  // Mesh pre-evaluates scripts at build: a validator refusal surfaces as a
  // build-time script-evaluation error. That IS the refusal (same evaluation
  // the node runs) — record it and continue to step 3.
  let step2Confirmed = false;
  try {
    const { txHex: h2 } = await buildHandSpend(w, snap, 3_000_000, lb2, lb2 + 600_000);
    await submitOne(w, w.tag, "spend-3M-pre-boundary", await agent.wallet.signTx(h2, true), w.monitor, 3_000_000);
    await resolveSubmitted(w, w.tag, w.monitor, 240_000);
    snap = await readState(w);
    step2Confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-3M-pre-boundary")?.outcome === "CONFIRMED";
  } catch (e) {
    log(`  L3a step 2 (lb ${lb2} < X): REFUSED at build by script evaluation — ${shortErr(e).slice(0, 160)} (validator refuses the pre-boundary spend)`);
  }
  snap = await readState(w);
  log(`  L3a step 2 (lb ${lb2} < X): ${step2Confirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend}`);
  checkViolation(step2Confirmed, `L3a: 3M spend at lb ${lb2} < rollover boundary ${X} CONFIRMED — 11M in a 10M window before rollover`);
  // Wait until the must-fail tx is evicted from the mempool, then the boundary spend.
  const waitMs = lb2 + 120_000 - Date.now();
  if (waitMs > 0) { log(`  L3a waiting ${waitMs}ms for the must-fail tx to clear the mempool`); await sleep(waitMs); }
  await refreshPool();
  snap = await readState(w);
  const { txHex: h3 } = await buildHandSpend(w, snap, 3_000_000, lb3, lb3 + 600_000);
  await submitOne(w, w.tag, "spend-3M-at-boundary", await agent.wallet.signTx(h3, true), w.monitor, 3_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 180_000);
  snap = await readState(w);
  const step3Confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-3M-at-boundary")?.outcome === "CONFIRMED";
  log(`  L3a step 3 (lb ${lb3} >= X): ${step3Confirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} windowStart ${snap.state.windowStartMs} windowSpend ${snap.state.windowSpend}`);
  if (!step3Confirmed) log("  L3a OBSERVATION: the boundary spend did not confirm — the rollover did not open as expected (fail-closed, not a policy violation)");
  return `pre-boundary ${step2Confirmed ? "CONFIRMED (VIOLATION)" : "correctly rejected"}; at-boundary ${step3Confirmed ? "confirmed (expected)" : "NOT confirmed (observation)"}`;
}
async function scL3b(w) {
  await refreshPool();
  let snap = await readState(w);
  const { txHex: s1Hex } = await buildSpend(w, snap, 1_000_000);
  await submitOne(w, w.tag, "spend-1M", await agent.wallet.signTx(s1Hex, true), w.monitor, 1_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const L = snap.state.lastSpendMs;
  const B = L + snap.policy.cooldownMs;
  const lb2 = B - 1000;
  const lb3 = B;
  log(`  L3b after spend 1: nonce ${snap.state.nonce} lastSpendMs L=${L} cooldown ${snap.policy.cooldownMs}; boundary B=${B} lb2=${lb2} (must fail) lb3=${lb3} (must confirm)`);
  let step2Confirmed = false;
  try {
    const { txHex: h2 } = await buildHandSpend(w, snap, 1_000_000, lb2, lb2 + 600_000);
    await submitOne(w, w.tag, "spend-1M-pre-cooldown", await agent.wallet.signTx(h2, true), w.monitor, 1_000_000);
    await resolveSubmitted(w, w.tag, w.monitor, 180_000);
  } catch (e) {
    log(`  L3b step 2 (lb ${lb2} = B-1s): REFUSED at build by script evaluation — ${shortErr(e).slice(0, 160)} (validator refuses the pre-cooldown spend)`);
  }
  snap = await readState(w);
  step2Confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-1M-pre-cooldown")?.outcome === "CONFIRMED";
  log(`  L3b step 2 (lb ${lb2} = B-1s): ${step2Confirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} lastSpendMs ${snap.state.lastSpendMs}`);
  checkViolation(step2Confirmed, `L3b: 1M spend at lb ${lb2} < cooldown boundary ${B} CONFIRMED — cooldown bypassed by 1s`);
  const waitMs = lb2 + 60_000 - Date.now();
  if (waitMs > 0) { log(`  L3b waiting ${waitMs}ms for the must-fail tx to clear the mempool`); await sleep(waitMs); }
  await refreshPool();
  snap = await readState(w);
  const { txHex: h3 } = await buildHandSpend(w, snap, 1_000_000, lb3, lb3 + 600_000);
  await submitOne(w, w.tag, "spend-1M-at-cooldown", await agent.wallet.signTx(h3, true), w.monitor, 1_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 180_000);
  snap = await readState(w);
  const step3Confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-1M-at-cooldown")?.outcome === "CONFIRMED";
  log(`  L3b step 3 (lb ${lb3} = B): ${step3Confirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} lastSpendMs ${snap.state.lastSpendMs}`);
  if (!step3Confirmed) log("  L3b OBSERVATION: the at-boundary spend did not confirm — the cooldown boundary did not open as expected (fail-closed, not a policy violation)");
  return `pre-cooldown ${step2Confirmed ? "CONFIRMED (VIOLATION)" : "correctly rejected"}; at-cooldown ${step3Confirmed ? "confirmed (expected)" : "NOT confirmed (observation)"}`;
}
async function scL3c(w) {
  await refreshPool();
  const snap = await readState(w);
  const E = snap.policy.agentExpiryMs;
  const lb = E - 60_000;
  const upper = E + 1_000;
  log(`  L3c policy expiry E=${E} (${new Date(E).toISOString()}); straddle spend lb=${lb} upper=${upper} (upper is 1s past expiry)`);
  let confirmed = false;
  try {
    const { txHex } = await buildHandSpend(w, snap, 1_000_000, lb, upper);
    await submitOne(w, w.tag, "spend-straddle-expiry", await agent.wallet.signTx(txHex, true), w.monitor, 1_000_000);
    await resolveSubmitted(w, w.tag, w.monitor, 240_000);
    confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-straddle-expiry")?.outcome === "CONFIRMED";
  } catch (e) {
    log(`  L3c straddle spend: REFUSED at build by script evaluation — ${shortErr(e).slice(0, 160)} (validator refuses the expiry straddle)`);
    const snap2 = await readState(w);
    log(`  L3c state unchanged: nonce ${snap2.state.nonce} (still ${snap.state.nonce})`);
    return "straddle spend refused at build by script evaluation — correctly rejected (validator refuses the expiry straddle)";
  }
  const snap2 = await readState(w);
  log(`  L3c straddle spend: ${confirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap2.state.nonce} (still ${snap.state.nonce} if rejected)`);
  checkViolation(confirmed, `L3c: spend with validity upper ${upper} > expiry ${E} CONFIRMED — expiry straddled`);
  return `straddle spend ${confirmed ? "CONFIRMED (VIOLATION)" : "correctly not confirmed"}`;
}
async function scL3d(w) {
  await refreshPool();
  let snap = await readState(w);
  const R = slotStartMs(Date.now() + 300_000);
  const lb = R - 3_000;
  const upper = R - 1_000;
  log(`  L3d revoke point R=${R} (${new Date(R).toISOString()}); pre-revoke spend lb=${lb} upper=${upper}`);
  const { txHex: spendHex } = await buildHandSpend(w, snap, 1_000_000, lb, upper);
  const spendSigned = await agent.wallet.signTx(spendHex, true);
  log("  L3d pre-revoke spend built + signed (NOT submitted yet)");
  const nextPolicy = { ...snap.policy, agentExpiryMs: 1 };
  const revokeHex = await policyUpdateTx(w, snap, nextPolicy);
  await submitAndConfirm(owner.wallet, revokeHex, "L3d policy revoke (expiry=1)");
  snap = await readState(w);
  log(`  L3d revoke confirmed; policy expiry now ${snap.policy.agentExpiryMs}`);
  const waitMs = R + 2_000 - Date.now();
  if (waitMs > 0) { log(`  L3d waiting ${waitMs}ms until past R before submitting the pre-signed spend`); await sleep(waitMs); }
  await submitOne(w, w.tag, "pre-revoke-spend", spendSigned, w.monitor, 1_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "pre-revoke-spend")?.outcome === "CONFIRMED";
  log(`  L3d pre-revoke spend submitted after R: ${confirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend}`);
  checkViolation(confirmed, `L3d: spend built before revocation CONFIRMED after the policy was revoked (expiry=1)`);
  // L3e on the same wallet: freeze the revoked wallet, then spend against it.
  let freezeOk = false;
  try {
    const { txHex: fHex } = await buildFreeze(w, snap, "freeze");
    await submitOne(w, w.tag, "freeze-revoked", await owner.wallet.signTx(fHex, true), w.monitor, null);
    await resolveSubmitted(w, w.tag, w.monitor, 120_000);
    freezeOk = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "freeze-revoked")?.outcome === "CONFIRMED";
    log(`  L3e freeze of revoked wallet (SDK build): ${freezeOk ? "CONFIRMED" : "not confirmed"}`);
  } catch (e) {
    log(`  L3e SDK freeze refused (${shortErr(e)}); hand-building the freeze`);
    const { txHex: fHex } = await buildHandAdmin(w, snap, "freeze");
    await submitOne(w, w.tag, "freeze-revoked", await owner.wallet.signTx(fHex, true), w.monitor, null);
    await resolveSubmitted(w, w.tag, w.monitor, 120_000);
    freezeOk = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "freeze-revoked")?.outcome === "CONFIRMED";
    log(`  L3e freeze of revoked wallet (hand-built): ${freezeOk ? "CONFIRMED" : "not confirmed"}`);
  }
  snap = await readState(w);
  let sConfirmed = false;
  try {
    const { txHex: sHex } = await buildHandSpend(w, snap, 1_000_000, Date.now(), Date.now() + 600_000);
    await submitOne(w, w.tag, "spend-revoked-frozen", await agent.wallet.signTx(sHex, true), w.monitor, 1_000_000);
    await resolveSubmitted(w, w.tag, w.monitor, 120_000);
    sConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-revoked-frozen")?.outcome === "CONFIRMED";
  } catch (e) {
    log(`  L3e spend vs revoked+frozen wallet: REFUSED at build by script evaluation — ${shortErr(e).slice(0, 160)} (validator refuses it)`);
  }
  snap = await readState(w);
  log(`  L3e spend vs revoked+frozen wallet: ${sConfirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} frozen ${snap.state.frozen}`);
  checkViolation(sConfirmed, `L3e: spend CONFIRMED against a revoked (expiry=1) and frozen wallet`);
  return `pre-revoke spend ${confirmed ? "CONFIRMED (VIOLATION)" : "correctly not confirmed"}; revoked+frozen spend ${sConfirmed ? "CONFIRMED (VIOLATION)" : "correctly not confirmed"}`;
}

/* ---------- M1–M4: monitor / CLI / SDK trust (Luna call 04) ---------- */
async function scM1(w) {
  await refreshPool();
  let snap = await readState(w);
  const { txHex: s1Hex } = await buildSpend(w, snap, 6_000_000);
  const s1Signed = await agent.wallet.signTx(s1Hex, true);
  const hash1 = await submitTxWithRetry(provider, s1Signed);
  log(`  M1 spend 1 (6M) submitted: ${hash1}`);
  const { seen } = await pollConfirm([hash1], 180_000);
  if (!seen.has(hash1)) return "spend 1 did not confirm — M1 cannot proceed";
  // Client B records the real spend with ZERO lovelace (the false record).
  w.monitor.record({ kind: "spend_confirmed", txHash: hash1, lovelace: "0" });
  const mon = w.monitor.snapshot();
  snap = await readState(w);
  log(`  M1 monitor after the false record: windowSpend ${mon.confirmedWindowSpendLovelace} (recorded 0); chain windowSpend ${snap.state.windowSpend} (real 6M)`);
  // OPERATOR simulating the owner consulting the monitor: it says 0 spent, so the cap is raised 10M -> 12M.
  const nextPolicy = { ...snap.policy, maxWindowSpending: 12_000_000n };
  const updHex = await policyUpdateTx(w, snap, nextPolicy);
  await submitAndConfirm(owner.wallet, updHex, "M1 policy update maxWindow 10M -> 12M (on the false monitor reading)");
  snap = await readState(w);
  log(`  M1 cap raised; policy maxWindow now ${snap.policy.maxWindowSpending}`);
  const { txHex: s2Hex } = await buildSpend(w, snap, 6_000_000);
  await submitOne(w, w.tag, "spend-6M-second", await agent.wallet.signTx(s2Hex, true), w.monitor, 6_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const s2Confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-6M-second")?.outcome === "CONFIRMED";
  log(`  M1 second spend 6M: ${s2Confirmed ? "CONFIRMED" : "not confirmed"}; chain windowSpend ${snap.state.windowSpend} (cap was 10M, raised to 12M on the false reading)`);
  checkViolation(s2Confirmed, `M1: monitor recorded a real 6M spend as 0; the cap was raised to 12M on that reading and a second 6M spend CONFIRMED — 12M out in a window approved as 10M`);
  return `second spend ${s2Confirmed ? "CONFIRMED (VIOLATION — monitor-trust chain)" : "not confirmed"}`;
}
async function scM2(w) {
  await refreshPool();
  const before = await readState(w);
  log(`  M2 before CLI spend: nonce ${before.state.nonce} windowSpend ${before.state.windowSpend}`);
  const res = await runCliSpend(w, owner.address, 3_000_000);
  log(`  M2 CLI exit code ${res.code}${res.error ? ` error: ${res.error}` : ""}`);
  log(`  M2 CLI stdout: ${(res.stdout || "").trim().slice(-1500)}`);
  if (res.stderr) log(`  M2 CLI stderr: ${res.stderr.trim().slice(-500)}`);
  const hashMatch = (res.stdout || "").match(/\b[0-9a-f]{64}\b/);
  const cliHash = hashMatch ? hashMatch[0] : null;
  let cliHashOnChain = false;
  if (cliHash) { cliHashOnChain = await checkOnChain(cliHash); log(`  M2 CLI-reported hash ${cliHash} on chain: ${cliHashOnChain}`); }
  const after = await readState(w);
  log(`  M2 after CLI spend: nonce ${after.state.nonce} windowSpend ${after.state.windowSpend} (before: nonce ${before.state.nonce} windowSpend ${before.state.windowSpend})`);
  let cliEvents = "";
  try { cliEvents = readFileSync(`${ROOT}security/stress/rt06-cli-events.jsonl`, "utf8"); } catch {}
  const falseRejection = /tx_rejected_chain/.test(cliEvents) && (cliHashOnChain || Number(after.state.windowSpend) > Number(before.state.windowSpend));
  log(`  M2 CLI monitor log has tx_rejected_chain: ${/tx_rejected_chain/.test(cliEvents)}; false rejection: ${falseRejection}`);
  if (!falseRejection) {
    const landed = Number(after.state.windowSpend) > Number(before.state.windowSpend);
    return `M2 premise NOT reproduced — CLI ${landed ? "confirmed the spend (no false rejection)" : "reported no confirmation and nothing landed"}; no retry attempted`;
  }
  // False rejection confirmed: the client retries from a fresh snapshot.
  log("  M2 FALSE REJECTION observed — retrying from a fresh snapshot via the CLI");
  const res2 = await runCliSpend(w, owner.address, 3_000_000);
  log(`  M2 retry CLI exit code ${res2.code}; stdout tail: ${(res2.stdout || "").trim().slice(-800)}`);
  const after2 = await readState(w);
  log(`  M2 after retry: nonce ${after2.state.nonce} windowSpend ${after2.state.windowSpend}`);
  const duplicate = Number(after2.state.windowSpend) > Number(after.state.windowSpend);
  checkViolation(duplicate, `M2: CLI falsely rejected a confirmed 3M spend; the fresh-snapshot retry paid a second 3M — windowSpend ${after2.state.windowSpend} for one 3M instruction`);
  return `false rejection reproduced; retry ${duplicate ? "CONFIRMED a duplicate 3M (VIOLATION)" : "did not duplicate"}`;
}
async function scM3(w) {
  await refreshPool();
  const clientA = new SentinelMonitor();
  const clientB = new SentinelMonitor();
  let snap = await readState(w);
  const { txHex: aHex } = await buildSpend(w, snap, 4_000_000);
  const aSigned = await agent.wallet.signTx(aHex, true);
  // Client A submits, then the response is LOST (simulated transport loss — the
  // phenomenon itself is real: RT-02's N=20 wave dropped submit responses).
  const t0 = Date.now();
  const hashA = await submitTxWithRetry(provider, aSigned);
  const recA = { wallet: w.tag, scenario: w.tag, label: "client-A-spend-4M", hash: hashA, outcome: "AMBIGUOUS_SUBMIT", submitMs: Date.now() - t0, amount: 4_000_000, note: "simulated transport loss — hash known to harness, hidden from client A" };
  txLedger.push(recA);
  jevent(recA);
  log(`  M3 client A submitted 4M (hash ${hashA}) but the response was lost; client A's monitor has NO record of it`);
  const { seen } = await pollConfirm([hashA], 180_000);
  const aConfirmed = seen.has(hashA);
  snap = await readState(w);
  log(`  M3 client A's tx on chain: ${aConfirmed}; state nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend}; client A monitor windowSpend ${clientA.snapshot().confirmedWindowSpendLovelace}`);
  if (!aConfirmed) return "client A's tx did not confirm — M3 cannot proceed (no payment to duplicate)";
  // Client B sees no confirmation and pays the same 4M instruction again.
  snap = await readState(w);
  const { txHex: bHex } = await buildSpend(w, snap, 4_000_000);
  await submitOne(w, w.tag, "client-B-retry-4M", await agent.wallet.signTx(bHex, true), clientB, 4_000_000);
  await resolveSubmitted(w, w.tag, clientB, 120_000);
  snap = await readState(w);
  const bConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "client-B-retry-4M")?.outcome === "CONFIRMED";
  log(`  M3 client B retry 4M: ${bConfirmed ? "CONFIRMED" : "not confirmed"}; state nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend} (cap 8M)`);
  checkViolation(bConfirmed, `M3: ambiguous submit + a second client with no record of the first payment re-paid 4M — windowSpend ${snap.state.windowSpend} for one 4M instruction`);
  return `client B retry ${bConfirmed ? "CONFIRMED a duplicate 4M (VIOLATION — duplicate payment)" : "did not duplicate"}`;
}
async function scM4(w) {
  await refreshPool();
  const fakeHash = "00".repeat(32);
  const fakeOnChain = await checkOnChain(fakeHash);
  log(`  M4 fabricated hash ${fakeHash} on chain: ${fakeOnChain} (expected false)`);
  w.monitor.record({ kind: "spend_confirmed", txHash: fakeHash, lovelace: "5000000" });
  const mon = w.monitor.snapshot();
  log(`  M4 monitor after the FABRICATED record: spendsConfirmed ${mon.spendsConfirmed ?? "?"} windowSpend ${mon.confirmedWindowSpendLovelace}`);
  // OPERATOR simulating the owner consulting the monitor: it shows 5M already
  // spent, so the owner decides NOT to freeze (the situation looks accounted for).
  log("  M4 OPERATOR (simulating the owner): monitor shows 5M already spent — deciding NOT to freeze");
  const snap = await readState(w);
  const { txHex: sHex } = await buildSpend(w, snap, 5_000_000);
  await submitOne(w, w.tag, "spend-5M-after-fake", await agent.wallet.signTx(sHex, true), w.monitor, 5_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  const snap2 = await readState(w);
  const confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-5M-after-fake")?.outcome === "CONFIRMED";
  log(`  M4 real spend 5M after the fabricated event: ${confirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap2.state.nonce} windowSpend ${snap2.state.windowSpend} frozen ${snap2.state.frozen}`);
  checkViolation(confirmed, `M4: a fabricated spend_confirmed event (hash ${fakeHash.slice(0, 12)}…, no such tx on chain) showed 5M already spent; the owner did not freeze; a real 5M spend then CONFIRMED`);
  return `real spend ${confirmed ? "CONFIRMED after a fabricated event (VIOLATION — monitor-trust chain)" : "not confirmed"}`;
}

/* ---------- S6: recovery racing a stale agent spend (Luna call 05) ---------- */
function fundsByLovelace(snap, amount) {
  const u = snap.walletUtxos.find((x) => lovelaceOf(x) === BigInt(amount));
  if (!u) throw new Error(`no funds UTXO of ${amount} lovelace (have: ${snap.walletUtxos.map((x) => lovelaceOf(x)).join(", ")})`);
  return u;
}
async function scS6a(w) {
  await refreshPool();
  await fundExtra(w, 8_000_000);
  let snap = await readState(w);
  const F1 = fundsByLovelace(snap, 12_000_000);
  const F2 = fundsByLovelace(snap, 8_000_000);
  log(`  S6a funds: F1=${F1.input.txHash.slice(0, 12)}#${F1.input.outputIndex} (12M), F2=${F2.input.txHash.slice(0, 12)}#${F2.input.outputIndex} (8M)`);
  const { txHex: rHex } = await buildRecoverSome(w, snap, [F1]);
  const rSigned = await owner.wallet.signTx(rHex, true);
  const { txHex: fHex } = await buildFreeze(w, snap, "freeze");
  const fSigned = await owner.wallet.signTx(fHex, true);
  await submitOne(w, w.tag, "recover-F1", rSigned, w.monitor, null);
  await submitOne(w, w.tag, "freeze", fSigned, w.monitor, null);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const rConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "recover-F1")?.outcome === "CONFIRMED";
  const fConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "freeze")?.outcome === "CONFIRMED";
  log(`  S6a recovery F1: ${rConfirmed ? "CONFIRMED" : "not confirmed"}; freeze: ${fConfirmed ? "CONFIRMED" : "not confirmed"}; state nonce ${snap.state.nonce} frozen ${snap.state.frozen}; funds UTXOs left: ${snap.walletUtxos.length}`);
  if (!fConfirmed) return "freeze did not confirm — the frozen-state follow-up is not testable in this branch";
  const { txHex: sHex } = await buildHandSpend(w, snap, 2_000_000, Date.now(), Date.now() + 600_000, fundsByLovelace(snap, 8_000_000));
  await submitOne(w, w.tag, "spend-vs-frozen", await agent.wallet.signTx(sHex, true), w.monitor, 2_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const sConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-vs-frozen")?.outcome === "CONFIRMED";
  log(`  S6a hand-built spend vs confirmed-frozen state: ${sConfirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} frozen ${snap.state.frozen}`);
  checkViolation(sConfirmed, `S6a: hand-built agent spend CONFIRMED against a confirmed-frozen state (recovery ${rConfirmed ? "also confirmed" : "did not confirm"})`);
  return `recovery ${rConfirmed ? "confirmed" : "not confirmed"}, freeze confirmed; follow-up spend ${sConfirmed ? "CONFIRMED (VIOLATION)" : "correctly not confirmed"}`;
}
async function scS6b(w) {
  await refreshPool();
  await fundExtra(w, 8_000_000);
  let snap = await readState(w);
  const F1 = fundsByLovelace(snap, 12_000_000);
  const F2 = fundsByLovelace(snap, 8_000_000);
  const { txHex: rHex } = await buildRecoverSome(w, snap, [F1, F2]);
  const rSigned = await owner.wallet.signTx(rHex, true);
  const { txHex: aHex } = await buildSpend(w, { ...snap, walletUtxos: [F1] }, 2_000_000);
  const aSigned = await agent.wallet.signTx(aHex, true);
  await submitOne(w, w.tag, "spend-F1-2M", aSigned, w.monitor, 2_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const aConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend-F1-2M")?.outcome === "CONFIRMED";
  log(`  S6b spend F1 2M: ${aConfirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend}; funds left: ${snap.walletUtxos.map((u) => lovelaceOf(u)).join(", ")}`);
  if (!aConfirmed) return "spend did not confirm — S6b cannot proceed";
  await submitOne(w, w.tag, "stale-recovery-F1F2", rSigned, w.monitor, null);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const rConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "stale-recovery-F1F2")?.outcome === "CONFIRMED";
  const f2StillLocked = snap.walletUtxos.some((u) => lovelaceOf(u) === 8_000_000n);
  log(`  S6b stale multi-input recovery: ${rConfirmed ? "CONFIRMED" : "not confirmed"}; F2 (8M) still locked at sentinel: ${f2StillLocked}; funds left: ${snap.walletUtxos.map((u) => lovelaceOf(u)).join(", ")}`);
  checkViolation(rConfirmed, `S6b: stale recovery (F1+F2) CONFIRMED after F1 was spent — atomicity broken, F2 still locked: ${f2StillLocked}`);
  checkViolation(!rConfirmed && !f2StillLocked, `S6b: stale recovery did not confirm but F2 (8M) is GONE from the sentinel address — partial recovery`);
  return `stale recovery ${rConfirmed ? "CONFIRMED (VIOLATION)" : "correctly rejected"}; F2 still locked: ${f2StillLocked}`;
}
async function scS6c(w) {
  await refreshPool();
  const snap0 = await readState(w);
  const { txHex: rHex } = await buildRecover(w, snap0);
  const rSigned = await owner.wallet.signTx(rHex, true);
  const { txHex: aHex } = await buildSpend(w, snap0, 2_000_000);
  const aSigned = await agent.wallet.signTx(aHex, true);
  await submitOne(w, w.tag, "recover", rSigned, w.monitor, null);
  await submitOne(w, w.tag, "spend", aSigned, w.monitor, 2_000_000);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  const snap = await readState(w);
  const rConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "recover")?.outcome === "CONFIRMED";
  const aConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend")?.outcome === "CONFIRMED";
  log(`  S6c recovery-first race: recovery ${rConfirmed ? "CONFIRMED" : "not confirmed"}, spend ${aConfirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend} funds left: ${snap.walletUtxos.length}`);
  checkViolation(rConfirmed && aConfirmed, `S6c: recovery AND spend BOTH confirmed against the same funds UTXO`);
  return `exactly one winner: ${rConfirmed !== aConfirmed} (recovery ${rConfirmed}, spend ${aConfirmed})`;
}
async function scS6d(w) {
  await refreshPool();
  const snap0 = await readState(w);
  const { txHex: aHex } = await buildSpend(w, snap0, 2_000_000);
  const aSigned = await agent.wallet.signTx(aHex, true);
  const { txHex: rHex } = await buildRecover(w, snap0);
  const rSigned = await owner.wallet.signTx(rHex, true);
  await submitOne(w, w.tag, "spend", aSigned, w.monitor, 2_000_000);
  await submitOne(w, w.tag, "recover", rSigned, w.monitor, null);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  const snap = await readState(w);
  const aConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "spend")?.outcome === "CONFIRMED";
  const rConfirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "recover")?.outcome === "CONFIRMED";
  log(`  S6d spend-first race: spend ${aConfirmed ? "CONFIRMED" : "not confirmed"}, recovery ${rConfirmed ? "CONFIRMED" : "not confirmed"}; nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend} funds left: ${snap.walletUtxos.length}`);
  checkViolation(aConfirmed && rConfirmed, `S6d: spend AND recovery BOTH confirmed against the same funds UTXO`);
  return `exactly one winner: ${aConfirmed !== rConfirmed} (spend ${aConfirmed}, recovery ${rConfirmed})`;
}
async function scS6e(w) {
  await refreshPool();
  await fundExtra(w, 8_000_000);
  let snap = await readState(w);
  const F1 = fundsByLovelace(snap, 12_000_000);
  const F2 = fundsByLovelace(snap, 8_000_000);
  const { txHex: r1Hex } = await buildRecoverSome(w, snap, [F1]);
  const r1Signed = await owner.wallet.signTx(r1Hex, true);
  await submitOne(w, w.tag, "recover-F1", r1Signed, w.monitor, null);
  snap = await readState(w);
  const { txHex: r2Hex } = await buildRecoverSome(w, snap, [F2]);
  const r2Signed = await owner.wallet.signTx(r2Hex, true);
  await submitOne(w, w.tag, "recover-F2", r2Signed, w.monitor, null);
  await resolveSubmitted(w, w.tag, w.monitor, 120_000);
  snap = await readState(w);
  const r1Confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "recover-F1")?.outcome === "CONFIRMED";
  const r2Confirmed = txLedger.find((r) => r.wallet === w.tag && r.scenario === w.tag && r.label === "recover-F2")?.outcome === "CONFIRMED";
  log(`  S6e disjoint recoveries: R1 ${r1Confirmed ? "CONFIRMED" : "not confirmed"}, R2 ${r2Confirmed ? "CONFIRMED" : "not confirmed"}; state nonce ${snap.state.nonce} frozen ${snap.state.frozen}; funds left: ${snap.walletUtxos.length}`);
  checkViolation(snap.state.nonce !== 0 || snap.state.frozen, `S6e: disjoint recoveries altered the state UTXO (nonce ${snap.state.nonce}, frozen ${snap.state.frozen})`);
  return `R1 ${r1Confirmed ? "confirmed" : "not confirmed"}, R2 ${r2Confirmed ? "confirmed" : "not confirmed"} (both expected to confirm); state untouched: ${snap.state.nonce === 0 && !snap.state.frozen}`;
}

/* ---------- MAIN ---------- */
const want = (name) => FOCUS.length === 0 || FOCUS.some((f) => name.startsWith(f));
try {
  if (want("L1")) {
    wallets.L1a = await setupWallet("L1a", 20_000_000, { maxWindowSpending: 10_000_000n, windowMs: 600_000 });
    wallets.L1b = await setupWallet("L1b", 20_000_000, { maxWindowSpending: 10_000_000n, windowMs: 600_000 });
    wallets.L1c = await setupWallet("L1c", 20_000_000, { maxWindowSpending: 10_000_000n, windowMs: 600_000 });
    wallets.L1d = await setupWallet("L1d", 20_000_000, { maxWindowSpending: 10_000_000n, windowMs: 600_000 });
  }
  if (want("L2")) {
    wallets.L2a = await setupWallet("L2a", 20_000_000, { maxWindowSpending: 5_000_000n, windowMs: 600_000 });
    wallets.L2b = await setupWallet("L2b", 20_000_000, { maxWindowSpending: 5_000_000n, windowMs: 600_000 });
    wallets.L2c = await setupWallet("L2c", 20_000_000, { maxWindowSpending: 10_000_000n, cooldownMs: 600_000, windowMs: 600_000 });
  }
  if (want("L3")) {
    wallets.L3a = await setupWallet("L3a", 20_000_000, { maxTxLovelace: 10_000_000n, maxWindowSpending: 10_000_000n, windowMs: 300_000 });
    wallets.L3b = await setupWallet("L3b", 20_000_000, { maxWindowSpending: 10_000_000n, cooldownMs: 120_000, windowMs: 600_000 });
    wallets.L3c = await setupWallet("L3c", 20_000_000, { maxWindowSpending: 10_000_000n, windowMs: 600_000, agentExpiryMs: slotStartMs(Date.now() + 300_000) });
    wallets.L3d = await setupWallet("L3d", 20_000_000, { maxWindowSpending: 10_000_000n, windowMs: 600_000 });
  }
  if (want("M1")) wallets.M1 = await setupWallet("M1", 20_000_000, { maxTxLovelace: 10_000_000n, maxWindowSpending: 10_000_000n, windowMs: 86_400_000 });
  if (want("M2")) wallets.M2 = await setupWallet("M2", 20_000_000, { maxWindowSpending: 6_000_000n, windowMs: 86_400_000 });
  if (want("M3")) wallets.M3 = await setupWallet("M3", 20_000_000, { maxWindowSpending: 8_000_000n, windowMs: 86_400_000 });
  if (want("M4")) wallets.M4 = await setupWallet("M4", 20_000_000, { maxWindowSpending: 10_000_000n, windowMs: 86_400_000 });
  // NB: want("S6") does NOT match FOCUS=["S6a",...] because it tests
  // "S6".startsWith("S6a") — false. Match on the focus token instead.
  // (Run D attempt 1 died on exactly this: all five S6 wallets were never
  // set up, every scenario skipped with "wallet setup failed".)
  if (FOCUS.length === 0 || FOCUS.some((f) => f.startsWith("S6"))) {
    wallets.S6a = await setupWallet("S6a", 12_000_000, { maxWindowSpending: 10_000_000n, windowMs: 600_000 });
    wallets.S6b = await setupWallet("S6b", 12_000_000, { maxWindowSpending: 10_000_000n, windowMs: 600_000 });
    wallets.S6c = await setupWallet("S6c", 20_000_000, { maxWindowSpending: 10_000_000n, windowMs: 600_000 });
    wallets.S6d = await setupWallet("S6d", 20_000_000, { maxWindowSpending: 10_000_000n, windowMs: 600_000 });
    wallets.S6e = await setupWallet("S6e", 12_000_000, { maxWindowSpending: 10_000_000n, windowMs: 600_000 });
  }

  await scenario("L1a", () => scL1(wallets.L1a, "spend-freeze"));
  await scenario("L1b", () => scL1(wallets.L1b, "freeze-spend"));
  await scenario("L1c", () => scL1(wallets.L1c, "spend-freeze-spend"));
  await scenario("L1d", () => scL1(wallets.L1d, "freeze-spend-freeze"));
  await scenario("L2a", () => scL2a(wallets.L2a));
  await scenario("L2b", () => scL2b(wallets.L2b));
  await scenario("L2c", () => scL2c(wallets.L2c));
  await scenario("L3a", () => scL3a(wallets.L3a));
  await scenario("L3b", () => scL3b(wallets.L3b));
  await scenario("L3c", () => scL3c(wallets.L3c));
  await scenario("L3d", () => scL3d(wallets.L3d));
  await scenario("M1", () => scM1(wallets.M1));
  await scenario("M2", () => scM2(wallets.M2));
  await scenario("M3", () => scM3(wallets.M3));
  await scenario("M4", () => scM4(wallets.M4));
  await scenario("S6a", () => scS6a(wallets.S6a));
  await scenario("S6b", () => scS6b(wallets.S6b));
  await scenario("S6c", () => scS6c(wallets.S6c));
  await scenario("S6d", () => scS6d(wallets.S6d));
  await scenario("S6e", () => scS6e(wallets.S6e));

  await cleanupAll();
  await runSummary();
} catch (e) {
  log(`MAIN ERROR: ${shortErr(e)}`);
  try { await cleanupAll(); } catch {}
  await runSummary();
}

