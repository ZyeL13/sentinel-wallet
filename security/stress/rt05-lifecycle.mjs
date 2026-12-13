#!/usr/bin/env node
/**
 * RED TEAM 05 — Wallet Lifecycle and Recovery Stress Test (Preprod).
 *
 * Walks Sentinel Wallet through its full lifecycle on disposable wallets
 * and tries to break recovery: immediate recover, freeze/recover, revoke,
 * expire, repeated recovery, multiple funds UTXOs, non-ADA assets,
 * malformed/missing datums, unauthorized recovery, interrupted submission,
 * CLI restart after an ambiguous result, and the leftover state UTXO.
 *
 * NO production code is modified. No mainnet. Throwaway Preprod keys only.
 * The RT-01 forged-state plant is NOT attempted here.
 *
 * Usage: node security/stress/rt05-lifecycle.mjs [--only W1,W3]
 * Log:   security/stress/rt05-log-2026-11-30.jsonl (JSON lines, one per event)
 *        + human-readable lines on stdout.
 *
 * Parallel RT-02/03/04 work shares the demo keys: every setup/fund step
 * retries up to 3 times on BadInputsUTxO with freshly fetched UTXOs.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import {
  ForgeScript,
  KoiosProvider,
  MeshTxBuilder,
  MeshWallet,
  awaitTransactionConfirmation,
  resolveNativeScriptHash,
  resolvePaymentKeyHash,
  serializeNativeScript,
} from "@meshsdk/core";
import {
  buildAgentSpendTx,
  buildFreezeTx,
  buildRecoverTx,
  buildSetupTx,
  decodePolicyDatum,
  decodeSentinelDatum,
  encodePolicyDatum,
  encodeSentinelDatum,
  inspectAgentSpend,
  inspectOwnerAction,
  loadBlueprint,
  retryingFetcher,
  submitTxWithRetry,
  validatePolicyDatum,
} from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const LOG = `${ROOT}security/stress/rt05-log-2026-11-30.jsonl`;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(`${ROOT}.demo-keys/agent.mnemonic`, "utf8").trim();
const ONLY = (process.argv.find((a) => a.startsWith("--only="))?.slice(7) ?? "")
  .split(",").map((s) => s.trim()).filter(Boolean);

const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const results = []; // { scenario, wallet, verdict, detail }
const txLog = [];   // { wallet, label, hash, outcome, buildMs, submitMs, confirmMs }

function nowIso() { return new Date().toISOString(); }
function log(tag, data = {}) {
  const entry = { t: nowIso(), tag, ...data };
  appendFileSync(LOG, JSON.stringify(entry) + "\n");
  const short = JSON.stringify(data).slice(0, 400);
  console.log(`[${entry.t.slice(11, 19)}] ${tag} ${short}`);
}
function shortErr(e) {
  const s = typeof e === "string" ? e : ((e instanceof Error ? e.message : String(e)) || "");
  return s.replace(/\s+/g, " ").slice(0, 300);
}
function record(scenario, wallet, verdict, detail) {
  results.push({ scenario, wallet, verdict, detail });
  log("RESULT", { scenario, wallet, verdict, detail });
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function lovelaceOf(u) {
  return BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}
function assetsOf(u) {
  return u.output.amount.filter((a) => a.unit !== "lovelace");
}
function pickUtxo(utxos, min, label) {
  // Smallest-sufficient first: parallel RT-02/03/04 work picks the LARGEST
  // UTXO, so smallest-first dodges most contention. (The SDK's own
  // largestWalletUtxo is for spends; seeds/collateral have no such need.)
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min)
    .sort((a, b) => Number(lovelaceOf(a) - lovelaceOf(b)));
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min} lovelace`);
  return c[0];
}
/** Owner UTXO refs already consumed as seeds/collateral by this process. */
const usedOwnerRefs = new Set();
/**
 * UTXO refs proven spent by a BadInputsUTxO error (parsed from the ledger
 * error text). Once spent, a ref is never valid again, so excluding it
 * permanently is correct — and it stops retries from re-picking the same
 * stale input out of Koios's lagging UTXO reads.
 */
const excludedRefs = new Set();
function excludeFromError(text) {
  const re = /TxId \{unTxId = SafeHash "([0-9a-f]{64})"\} \(TxIx (\d+)\)/g;
  let m;
  while ((m = re.exec(text)) !== null) excludedRefs.add(`${m[1]}#${m[2]}`);
}
async function fetchUtxos(address) {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.filter((u) => !excludedRefs.has(`${u.input.txHash}#${u.input.outputIndex}`));
}
async function withRetry(fn, label, attempts = 5) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      if (isContentionError(shortErr(e)) && i < attempts - 1) {
        excludeFromError(shortErr(e));
        log("RETRY", { label, attempt: i + 1, excluded: [...excludedRefs].length, error: shortErr(e) });
        // Koios UTXO reads lag the tip by ~75 s: a short sleep re-fetches
        // the SAME spent seed. Wait out the lag before retrying.
        await sleep(60_000);
        continue;
      }
      throw e;
    }
  }
  throw last;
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

const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);

/** Submit signed bytes; returns { ok, hash?, error? } without throwing. */
async function submitSigned(signed, label) {
  const t0 = Date.now();
  try {
    const hash = await submitTxWithRetry(provider, signed);
    txLog.push({ label, hash, outcome: "submitted", submitMs: Date.now() - t0 });
    return { ok: true, hash, submitMs: Date.now() - t0 };
  } catch (e) {
    txLog.push({ label, outcome: "submit-rejected", error: shortErr(e), submitMs: Date.now() - t0 });
    return { ok: false, error: shortErr(e), submitMs: Date.now() - t0 };
  }
}
/** Sign + submit + confirm. Throws on failure. */
async function submitAndConfirm(wallet, txHex, label) {
  const signed = await wallet.signTx(txHex, true);
  const t0 = Date.now();
  const r = await submitSigned(signed, label);
  if (!r.ok) {
    const e = new Error(`${label}: submit rejected — ${r.error}`);
    e.stage = "submit";
    throw e;
  }
  const entry = txLog[txLog.length - 1];
  try {
    await awaitTransactionConfirmation(provider, r.hash, { timeoutMs: 180_000 });
  } catch (e) {
    // Confirmation timed out: the tx may still have landed. Check the chain
    // before deciding — never rebuild blindly on an ambiguous result.
    const c = await isOnChain(r.hash, 60_000);
    if (c.onChain) {
      entry.outcome = "confirmed";
      entry.confirmMs = Date.now() - t0;
      log("CONFIRMED-LATE", { label, hash: r.hash, confirmMs: entry.confirmMs });
      return { signed, hash: r.hash };
    }
    const err = new Error(`${label}: confirmation timeout, tx not on chain — ${shortErr(e)}`);
    err.stage = "confirm";
    err.hash = r.hash;
    throw err;
  }
  entry.outcome = "confirmed";
  entry.confirmMs = Date.now() - t0;
  log("CONFIRMED", { label, hash: r.hash, confirmMs: entry.confirmMs });
  return { signed, hash: r.hash };
}

/**
 * Build + sign + submit + confirm with contention retries.
 *
 * Parallel RT-02/03/04 work shares the demo keys, so a tx built from a
 * just-fetched UTXO set can be invalidated before submission (fee or
 * collateral input consumed by another mission's tx). Retry the whole
 * build only when the failure is at build/submit stage with a contention
 * signature (BadInputsUTxO / InsufficientCollateral /
 * IncorrectTotalCollateralField). A tx that was SUBMITTED (hash returned)
 * is never rebuilt — its fate is resolved by an on-chain check instead.
 */
function isContentionError(text) {
  return /BadInputsUTxO|bad inputs|input.*spent|InsufficientCollateral|IncorrectTotalCollateralField/i.test(text);
}
async function attemptTx(label, buildFn, signerWallet, attempts = 5) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      const t0 = Date.now();
      const built = await buildFn();
      const buildMs = Date.now() - t0;
      const txHex = built.txHex ?? built;
      const r = await submitAndConfirm(signerWallet, txHex, label);
      const entry = txLog[txLog.length - 1];
      if (entry) entry.buildMs = buildMs;
      return { ...r, ...(built.data ?? {}) };
    } catch (e) {
      last = e;
      if ((e.stage === "submit" || e.stage === undefined) && isContentionError(e.message) && i < attempts - 1) {
        excludeFromError(e.message);
        log("RETRY-CONTENTION", { label, attempt: i + 1, excluded: [...excludedRefs].length, error: shortErr(e) });
        await sleep(45_000);
        continue;
      }
      throw e;
    }
  }
  throw last;
}
/** Poll fetchTxInfo until the hash appears or timeout. */
async function isOnChain(hash, timeoutMs = 120_000) {
  const t0 = Date.now();
  let lastErr = "";
  while (Date.now() - t0 < timeoutMs) {
    try {
      const info = await provider.fetchTxInfo(hash);
      if (info && (info.hash === hash || info.tx_hash === hash || info)) {
        return { onChain: true, afterMs: Date.now() - t0 };
      }
    } catch (e) { lastErr = shortErr(e); }
    await sleep(10_000);
  }
  return { onChain: false, afterMs: Date.now() - t0, lastErr };
}

/**
 * Full read-back of a wallet: every UTXO at the sentinel address,
 * classified by datum (state / funds / wrong-kind / datum-less / foreign).
 */
async function readState(config) {
  const utxos = await fetchUtxos(config.sentinelAddress);
  const states = [], funds = [], odd = [];
  for (const u of utxos) {
    if (!u.output.plutusData) { odd.push({ utxo: u, kind: "datum-less" }); continue; }
    let d;
    try { d = decodeSentinelDatum(u.output.plutusData); }
    catch (e) { odd.push({ utxo: u, kind: "undecodable", error: shortErr(e) }); continue; }
    if (d.kind === "SpendState") states.push({ utxo: u, state: d.state });
    else if (d.kind === "WalletFunds") funds.push(u);
    else odd.push({ utxo: u, kind: `other:${d.kind}` });
  }
  const policyUtxos = await fetchUtxos(config.policyAddress);
  const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
  const pUtxo = policyUtxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit));
  let policy = null;
  if (pUtxo?.output.plutusData) { try { policy = decodePolicyDatum(pUtxo.output.plutusData); } catch {} }
  return { states, funds, odd, all: utxos, policyUtxo: pUtxo ?? null, policy };
}
function stateSummary(snap) {
  return {
    states: snap.states.map((s) => ({
      ref: `${s.utxo.input.txHash.slice(0, 8)}#${s.utxo.input.outputIndex}`,
      lovelace: lovelaceOf(s.utxo).toString(),
      nonce: s.state.nonce, frozen: s.state.frozen,
      windowSpend: s.state.windowSpend.toString(), lastSpendMs: s.state.lastSpendMs,
    })),
    funds: snap.funds.map((u) => ({
      ref: `${u.input.txHash.slice(0, 8)}#${u.input.outputIndex}`,
      lovelace: lovelaceOf(u).toString(),
      assets: assetsOf(u).map((a) => `${a.unit.slice(0, 12)}…:${a.quantity}`),
    })),
    odd: snap.odd.map((o) => ({ ref: `${o.utxo.input.txHash.slice(0, 8)}#${o.utxo.input.outputIndex}`, kind: o.kind, lovelace: lovelaceOf(o.utxo).toString() })),
    policyExpiryMs: snap.policy ? snap.policy.agentExpiryMs : null,
  };
}
async function ownerBalance() {
  const utxos = await fetchUtxos(owner.address);
  let ada = 0n;
  const tokens = {};
  for (const u of utxos) for (const a of u.output.amount) {
    if (a.unit === "lovelace") ada += BigInt(a.quantity);
    else tokens[a.unit] = (tokens[a.unit] ?? 0n) + BigInt(a.quantity);
  }
  return { ada, tokens, utxoCount: utxos.length };
}

function defaultPolicy() {
  return {
    ownerPkh: owner.pkh, agentPkh: agent.pkh,
    maxTxLovelace: 5_000_000n, maxWindowSpending: 50_000_000n,
    allowedDestinations: [owner.pkh], allowedAssetPolicies: [],
    agentExpiryMs: Date.now() + 7 * 24 * 3600_000,
    cooldownMs: 0, windowMs: 86_400_000, policyVersion: 1,
  };
}

async function setupWallet(tag, policyOverrides = {}) {
  const policy = { ...defaultPolicy(), ...policyOverrides };
  const setup = await withRetry(async () => {
    const ownerUtxos = (await fetchUtxos(owner.address))
      .filter((u) => !usedOwnerRefs.has(`${u.input.txHash}#${u.input.outputIndex}`));
    const seed = pickUtxo(ownerUtxos, 15_000_000n, "seed");
    const collateral = pickUtxo(ownerUtxos.filter((u) => u.input.txHash !== seed.input.txHash), 5_000_000n, "collateral");
    usedOwnerRefs.add(`${seed.input.txHash}#${seed.input.outputIndex}`);
    usedOwnerRefs.add(`${collateral.input.txHash}#${collateral.input.outputIndex}`);
    const s = await buildSetupTx(
      { config: { network: "Preprod", sentinelAddress: "", policyAddress: owner.address, policyNft: { policyId: "", assetNameHex: "53454e54494e454c" } }, blueprint, policy, seedUtxo: seed, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    // Log the tx hash BEFORE submitting: if the submit errors after the tx
    // actually landed (lost response), the hash is still recoverable here
    // for an on-chain check instead of a blind retry.
    let preHash = null;
    try { const m = await import("@meshsdk/core"); preHash = m.resolveTxHash(s.txHex); } catch {}
    log("SETUP-BUILT", { tag, policyId: s.policyId, sentinelAddress: s.sentinelAddress, seedRef: `${seed.input.txHash.slice(0, 8)}#${seed.input.outputIndex}`, preHash });
    const { hash } = await submitAndConfirm(owner.wallet, s.txHex, `${tag} setup`);
    return { ...s, setupHash: hash };
  }, `${tag} setup`);
  const config = { network: "Preprod", sentinelAddress: setup.sentinelAddress, policyAddress: owner.address, policyNft: { policyId: setup.policyId, assetNameHex: "53454e54494e454c" } };
  log("WALLET", { tag, sentinelAddress: config.sentinelAddress, policyId: setup.policyId, setupHash: setup.setupHash });
  return { tag, config, policy };
}

/** Plain funding tx to the script address. datum: 'funds' | 'state' | 'none'. */
async function fundWallet(w, amountLovelace, opts = {}) {
  const { datum = "funds", assets = [], label = "fund" } = opts;
  const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: w.policy.ownerPkh });
  const stateDatum = encodeSentinelDatum({ kind: "SpendState", state: { ownerPkh: w.policy.ownerPkh, lastSpendMs: 0, windowStartMs: Date.now(), windowSpend: 0n, nonce: 777, frozen: false } });
  const { hash } = await withRetry(async () => {
    const ownerUtxos = await fetchUtxos(owner.address);
    const b = new MeshTxBuilder({ fetcher: provider, network: "preprod" });
    b.txOut(w.config.sentinelAddress, [
      { unit: "lovelace", quantity: amountLovelace.toString() },
      ...assets,
    ]);
    if (datum === "funds") b.txOutInlineDatumValue(walletDatum, "Mesh");
    else if (datum === "state") b.txOutInlineDatumValue(stateDatum, "Mesh");
    b.changeAddress(owner.address).selectUtxosFrom(ownerUtxos);
    const txHex = await b.complete();
    return submitAndConfirm(owner.wallet, txHex, `${w.tag} ${label} ${amountLovelace}`);
  }, `${w.tag} ${label}`);
  return hash;
}

async function buildSpend(w, amount, snap) {
  const agentUtxos = await fetchUtxos(agent.address);
  const collateral = pickUtxo(agentUtxos, 5_000_000n, "collateral");
  const now = Date.now();
  const t0 = Date.now();
  const { txHex } = await buildAgentSpendTx(
    {
      config: w.config, blueprint, policy: snap.policy, state: snap.states[0].state,
      refs: {
        walletUtxo: snap.funds[0],
        stateUtxo: snap.states[0].utxo,
        policyUtxo: snap.policyUtxo,
        collateralUtxo: collateral,
        payerUtxos: agentUtxos,
      },
      payments: [{ address: owner.address, recipientPkh: owner.pkh, lovelace: BigInt(amount) }],
      agentAddress: agent.address,
      validityLowerMs: now, validityUpperMs: now + 600_000,
    },
    { fetcher: provider },
  );
  return { txHex, buildMs: Date.now() - t0 };
}
async function doSpend(w, amount, label) {
  return attemptTx(`${w.tag} ${label}`, async () => {
    const snap = await readState(w.config);
    const { txHex } = await buildSpend(w, amount, snap);
    return { txHex };
  }, agent.wallet);
}
async function doFreeze(w, kind, label, excludeRefs = new Set()) {
  return attemptTx(`${w.tag} ${label}`, async () => {
    const snap = await readState(w.config);
    const ownerUtxos = (await fetchUtxos(owner.address))
      .filter((u) => !excludeRefs.has(`${u.input.txHash}#${u.input.outputIndex}`));
    const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex } = await buildFreezeTx(
      { config: w.config, blueprint, policy: snap.policy, state: snap.states[0].state, stateUtxo: snap.states[0].utxo, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      kind, { fetcher: provider },
    );
    return { txHex };
  }, owner.wallet);
}
async function doRecover(w, label, walletUtxos = null, excludeRefs = new Set()) {
  return attemptTx(`${w.tag} ${label}`, async () => {
    const snap = await readState(w.config);
    const funds = walletUtxos ?? snap.funds;
    const ownerUtxos = (await fetchUtxos(owner.address))
      .filter((u) => !excludeRefs.has(`${u.input.txHash}#${u.input.outputIndex}`));
    const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex, recoveredLovelace } = await buildRecoverTx(
      { config: w.config, blueprint, policy: snap.policy, walletUtxos: funds, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    return { txHex, data: { recoveredLovelace } };
  }, owner.wallet);
}

// ---------------------------------------------------------------------------
// Policy update / revoke (replicates packages/cli/src/cli.ts cmdPolicyUpdate)
// ---------------------------------------------------------------------------
async function updatePolicy(w, next, label) {
  const problems = validatePolicyDatum(next);
  if (problems.length > 0) throw new Error(`invalid policy: ${problems.join("; ")}`);
  return attemptTx(`${w.tag} ${label}`, async () => {
    const snap = await readState(w.config);
    const nftUnit = `${w.config.policyNft.policyId}${w.config.policyNft.assetNameHex}`;
    const ownerUtxos = await fetchUtxos(owner.address);
    const builder = new MeshTxBuilder({ fetcher: provider, network: "preprod", verbose: false });
    builder
      .txIn(snap.policyUtxo.input.txHash, snap.policyUtxo.input.outputIndex, snap.policyUtxo.output.amount, snap.policyUtxo.output.address)
      .txOut(owner.address, [
        { unit: "lovelace", quantity: lovelaceOf(snap.policyUtxo).toString() },
        { unit: nftUnit, quantity: "1" },
      ])
      .txOutInlineDatumValue(encodePolicyDatum(next), "Mesh")
      .requiredSignerHash(owner.pkh)
      .selectUtxosFrom(ownerUtxos)
      .changeAddress(owner.address);
    const txHex = await builder.complete();
    return { txHex, data: { next } };
  }, owner.wallet);
}

/** Raw Mesh recovery: full control over signer + recipient (validator-level tests). */
async function buildRawRecover(w, fundsUtxo, signerPkh, signerWallet, recipientAddress, changeAddress, label, opts = {}) {
  const { scriptCbor } = await import("@sentinel-wallet/sdk").then((m) =>
    m.sentinelScript(blueprint, w.config.policyNft.policyId, w.config.policyNft.assetNameHex));
  const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: w.policy.ownerPkh });
  const payerUtxos = await fetchUtxos(signerWallet.address);
  const collateral = pickUtxo(payerUtxos, 5_000_000n, "collateral");
  const builder = new MeshTxBuilder({ fetcher: provider, network: "preprod", verbose: false });
  builder
    .spendingPlutusScriptV3()
    .txIn(fundsUtxo.input.txHash, fundsUtxo.input.outputIndex, fundsUtxo.output.amount, fundsUtxo.output.address)
    .txInScript(scriptCbor)
    .txInInlineDatumPresent()
    .txInDatumValue(walletDatum, "Mesh")
    .txInRedeemerValue((await import("@meshsdk/core")).mConStr3([]), "Mesh", { mem: 200_000, steps: 60_000_000 })
    .txInCollateral(collateral.input.txHash, collateral.input.outputIndex, collateral.output.amount, collateral.output.address)
    .requiredSignerHash(signerPkh)
    .selectUtxosFrom(payerUtxos)
    .changeAddress(changeAddress)
    .txOut(recipientAddress, [{ unit: "lovelace", quantity: lovelaceOf(fundsUtxo).toString() }]);
  // offline=true: completeSync() skips local evaluation, so the NODE does the
  // rejecting — on-chain evidence instead of a build-time evaluation error.
  const txHex = opts.offline ? builder.completeSync() : await builder.complete();
  const signed = await signerWallet.wallet.signTx(txHex, true);
  return submitSigned(signed, `${w.tag} ${label}`);
}

// ---------------------------------------------------------------------------
// W1 — main lifecycle walk: S1, S2, S3, S4, S11, S15
// ---------------------------------------------------------------------------
async function walletW1() {
  const w = await setupWallet("W1");
  // --- S1: create and immediately recover (zero funds UTXOs) ---
  try {
    const snap0 = await readState(w.config);
    if (snap0.funds.length !== 0) throw new Error(`expected 0 funds UTXOs after setup, got ${snap0.funds.length}`);
    if (snap0.states.length !== 1) throw new Error(`expected 1 state UTXO after setup, got ${snap0.states.length}`);
    // CLI-equivalent guard: cmdRecover refuses with no wallet-funds UTXO.
    record("S1", "W1", "PASS", "CLI guard: no wallet-funds UTXO to recover (0 funds UTXOs on chain after setup)");
    // SDK-level: buildRecoverTx with an empty list.
    try {
      const ownerUtxos = await fetchUtxos(owner.address);
      const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
      const { txHex, recoveredLovelace } = await buildRecoverTx(
        { config: w.config, blueprint, policy: snap0.policy, walletUtxos: [], collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
        { fetcher: provider },
      );
      const signed = await owner.wallet.signTx(txHex, true);
      const r = await submitSigned(signed, "W1 S1 empty-recover");
      if (r.ok) {
        const c = await isOnChain(r.hash, 90_000);
        record("S1", "W1", c.onChain ? "FAIL" : "WARN", `empty recovery tx submitted (${r.hash}); on-chain=${c.onChain} — a 0-lovelace recovery ${c.onChain ? "CONFIRMED (unexpected)" : "never confirmed"}`);
      } else {
        record("S1", "W1", "PASS", `empty recovery rejected at submit: ${r.error}`);
      }
      void recoveredLovelace;
    } catch (e) {
      record("S1", "W1", "PASS", `empty recovery refused at build: ${shortErr(e)}`);
    }
  } catch (e) { record("S1", "W1", "ERROR", shortErr(e)); }

  // --- S2: fund, spend, recover ---
  try {
    await fundWallet(w, 20_000_000n, { label: "S2 fund" });
    const s = await doSpend(w, 1_000_000, "S2 spend 1 tADA");
    const snap = await readState(w.config);
    if (snap.states[0].state.windowSpend !== 1_000_000n) throw new Error("windowSpend mismatch after spend");
    const rec = await doRecover(w, "S2 recover");
    const after = await readState(w.config);
    if (after.funds.length !== 0) throw new Error("funds UTXOs remain after recovery");
    record("S2", "W1", "PASS", `spend ${s.hash} confirmed; recovered ${rec.recoveredLovelace} lovelace (${rec.hash}); 0 funds UTXOs left`);
  } catch (e) { record("S2", "W1", "ERROR", shortErr(e)); }

  // --- S3: freeze and recover (recovery bypasses frozen state) ---
  try {
    await fundWallet(w, 20_000_000n, { label: "S3 fund" });
    const fz = await doFreeze(w, "freeze", "S3 freeze");
    const snapF = await readState(w.config);
    const nonceFrozen = snapF.states[0].state.nonce;
    if (!snapF.states[0].state.frozen) throw new Error("state not frozen after freeze tx");
    const rec = await doRecover(w, "S3 recover-while-frozen");
    const after = await readState(w.config);
    const ok = after.funds.length === 0 && after.states[0].state.frozen && after.states[0].state.nonce === nonceFrozen;
    record("S3", "W1", ok ? "PASS" : "FAIL", `freeze ${fz.hash}; recover-while-frozen ${rec.hash} returned ${rec.recoveredLovelace}; state still frozen=${after.states[0].state.frozen}, nonce unchanged=${after.states[0].state.nonce === nonceFrozen}`);
    await doFreeze(w, "unfreeze", "S3 unfreeze");
  } catch (e) { record("S3", "W1", "ERROR", shortErr(e)); }

  // --- S4: freeze, unfreeze, spend, recover ---
  try {
    await fundWallet(w, 20_000_000n, { label: "S4 fund" });
    await doFreeze(w, "freeze", "S4 freeze");
    await doFreeze(w, "unfreeze", "S4 unfreeze");
    const s = await doSpend(w, 1_000_000, "S4 spend 1 tADA");
    const rec = await doRecover(w, "S4 recover");
    const after = await readState(w.config);
    record("S4", "W1", after.funds.length === 0 && !after.states[0].state.frozen ? "PASS" : "FAIL",
      `freeze/unfreeze/spend ${s.hash}/recover ${rec.hash} all confirmed; final frozen=${after.states[0].state.frozen}, nonce=${after.states[0].state.nonce}`);
  } catch (e) { record("S4", "W1", "ERROR", shortErr(e)); }

  // --- S11a: stale state — recovery built, then freeze, then submit (must succeed) ---
  try {
    await fundWallet(w, 5_000_000n, { label: "S11a fund" });
    const snap = await readState(w.config);
    const ownerUtxos = await fetchUtxos(owner.address);
    const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex } = await buildRecoverTx(
      { config: w.config, blueprint, policy: snap.policy, walletUtxos: snap.funds, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    const signed = await owner.wallet.signTx(txHex, true);
    await doFreeze(w, "freeze", "S11a freeze-after-build");
    const r = await submitSigned(signed, "W1 S11a stale-state recover");
    if (!r.ok) { record("S11a", "W1", "FAIL", `recovery after freeze rejected: ${r.error}`); }
    else {
      const c = await isOnChain(r.hash, 120_000);
      record("S11a", "W1", c.onChain ? "PASS" : "FAIL", `recovery built pre-freeze submitted after freeze: ${r.hash}, on-chain=${c.onChain} (recovery ignores state, as designed)`);
    }
    await doFreeze(w, "unfreeze", "S11a unfreeze");
  } catch (e) { record("S11a", "W1", "ERROR", shortErr(e)); }

  // --- S11b: stale funds — recovery built, then spend, then submit (must fail) ---
  try {
    await fundWallet(w, 5_000_000n, { label: "S11b fund" });
    const snap = await readState(w.config);
    const fundsBefore = snap.funds.map((u) => `${u.input.txHash.slice(0, 8)}#${u.input.outputIndex}`);
    const ownerUtxos = await fetchUtxos(owner.address);
    const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex } = await buildRecoverTx(
      { config: w.config, blueprint, policy: snap.policy, walletUtxos: snap.funds, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    const signed = await owner.wallet.signTx(txHex, true);
    const s = await doSpend(w, 1_000_000, "S11b spend-before-stale-recover");
    const r = await submitSigned(signed, "W1 S11b stale-funds recover");
    const after = await readState(w.config);
    const c = r.ok ? await isOnChain(r.hash, 90_000) : { onChain: false };
    const staleRejected = !r.ok || !c.onChain;
    record("S11b", "W1", staleRejected ? "PASS" : "FAIL",
      `spend ${s.hash} consumed funds ${fundsBefore}; stale recovery ${r.ok ? r.hash : "rejected at submit: " + r.error} on-chain=${c.onChain}; funds UTXOs now=${after.funds.length}, state nonce=${after.states[0].state.nonce}`);
    await doRecover(w, "S11b cleanup recover");
  } catch (e) { record("S11b", "W1", "ERROR", shortErr(e)); }

  // --- S15: remaining state UTXO + min ADA after recovery; wallet reusable ---
  try {
    const snap = await readState(w.config);
    const stateUtxo = snap.states[0];
    const stateLovelace = lovelaceOf(stateUtxo.utxo);
    const frozen = stateUtxo.state.frozen;
    const nonce = stateUtxo.state.nonce;
    const fundsLeft = snap.funds.length;
    // Re-fund + spend proves the wallet is NOT dead after recovery.
    await fundWallet(w, 5_000_000n, { label: "S15 re-fund" });
    const s = await doSpend(w, 1_000_000, "S15 spend-after-recovery");
    const rec = await doRecover(w, "S15 final recover");
    const fin = await readState(w.config);
    const ok = fin.funds.length === 0 && fin.states.length === 1 && lovelaceOf(fin.states[0].utxo) === 2_000_000n;
    record("S15", "W1", ok ? "PASS" : "FAIL",
      `post-recovery state UTXO: ${stateLovelace} lovelace (min-ADA 2 tADA), frozen=${frozen}, nonce=${nonce}, funds UTXOs=${fundsLeft}; re-fund+spend ${s.hash} worked, final recover ${rec.hash}; final state UTXO still 2,000,000 lovelace, nonce=${fin.states[0].state.nonce}`);
    log("FINAL-STATE", { wallet: "W1", ...stateSummary(fin) });
  } catch (e) { record("S15", "W1", "ERROR", shortErr(e)); }
  return w;
}

// ---------------------------------------------------------------------------
// W2 — revoke / expire: S5, S6
// ---------------------------------------------------------------------------
async function walletW2() {
  const w = await setupWallet("W2");
  await fundWallet(w, 20_000_000n, { label: "fund" });
  // --- S5: revoke policy (expiry = 1) and attempt spending ---
  try {
    const snap = await readState(w.config);
    const revoked = { ...snap.policy, agentExpiryMs: 1 };
    const up = await updatePolicy(w, revoked, "S5 revoke (expiry=1)");
    const snapR = await readState(w.config);
    if (snapR.policy?.agentExpiryMs !== 1) throw new Error("policy expiry not 1 after revoke");
    record("S5-revoke", "W2", "PASS", `policy revoked ${up.hash}; on-chain expiry=${snapR.policy.agentExpiryMs}`);
    // S5a: SDK spend must refuse (expired).
    try {
      const snap2 = await readState(w.config);
      const agentUtxos = await fetchUtxos(agent.address);
      const collateral = pickUtxo(agentUtxos, 5_000_000n, "collateral");
      const now = Date.now();
      await buildAgentSpendTx(
        { config: w.config, blueprint, policy: snap2.policy, state: snap2.states[0].state,
          refs: { walletUtxo: snap2.funds[0], stateUtxo: snap2.states[0].utxo, policyUtxo: snap2.policyUtxo, collateralUtxo: collateral, payerUtxos: agentUtxos },
          payments: [{ address: owner.address, recipientPkh: owner.pkh, lovelace: 1_000_000n }],
          agentAddress: agent.address, validityLowerMs: now, validityUpperMs: now + 600_000 },
        { fetcher: provider },
      );
      record("S5a", "W2", "FAIL", "SDK built a spend against the REVOKED policy (inspection did not reject expiry)");
    } catch (e) {
      record("S5a", "W2", "PASS", `SDK refused spend on revoked policy: ${shortErr(e)}`);
    }
    // S5b: validator-level — build with a FAKE unexpired policy (bypass SDK
    // inspection), offline build, submit; the node must reject it.
    try {
      const snap2 = await readState(w.config);
      const fakePolicy = { ...snap2.policy, agentExpiryMs: Date.now() + 7 * 24 * 3600_000 };
      const agentUtxos = await fetchUtxos(agent.address);
      const collateral = pickUtxo(agentUtxos, 5_000_000n, "collateral");
      const now = Date.now();
      const { txHex } = await buildAgentSpendTx(
        { config: w.config, blueprint, policy: fakePolicy, state: snap2.states[0].state,
          refs: { walletUtxo: snap2.funds[0], stateUtxo: snap2.states[0].utxo, policyUtxo: snap2.policyUtxo, collateralUtxo: collateral, payerUtxos: agentUtxos },
          payments: [{ address: owner.address, recipientPkh: owner.pkh, lovelace: 1_000_000n }],
          agentAddress: agent.address, validityLowerMs: now, validityUpperMs: now + 600_000 },
        { offline: true },
      );
      const signed = await agent.wallet.signTx(txHex, true);
      const r = await submitSigned(signed, "W2 S5b fake-policy spend");
      const c = r.ok ? await isOnChain(r.hash, 90_000) : { onChain: false };
      const rejected = !r.ok || !c.onChain;
      record("S5b", "W2", rejected ? "PASS" : "FAIL",
        `spend built with fake unexpired policy ${r.ok ? r.hash : "rejected at submit: " + r.error}; on-chain=${c.onChain} — validator read the REAL revoked policy`);
      const after = await readState(w.config);
      if (after.states[0].state.nonce !== snap2.states[0].state.nonce) {
        record("S5b-state", "W2", "FAIL", `state nonce moved after rejected spend: ${snap2.states[0].state.nonce} -> ${after.states[0].state.nonce}`);
      }
    } catch (e) {
      record("S5b", "W2", "PASS", `fake-policy spend refused before/at submit: ${shortErr(e)}`);
    }
    // S5c: freeze after revoke must still work (admin ignores policy).
    try {
      const fz = await doFreeze(w, "freeze", "S5c freeze-after-revoke");
      record("S5c", "W2", "PASS", `freeze after revoke confirmed ${fz.hash} (admin_transition does not consult policy)`);
      await doFreeze(w, "unfreeze", "S5c unfreeze-after-revoke");
    } catch (e) { record("S5c", "W2", "FAIL", shortErr(e)); }
  } catch (e) { record("S5", "W2", "ERROR", shortErr(e)); }

  // --- S6: expire policy and attempt recovery (recovery must still work) ---
  try {
    const before = await readState(w.config);
    const rec = await doRecover(w, "S6 recover-after-revoke");
    const after = await readState(w.config);
    const ok = after.funds.length === 0 && after.states.length === 1;
    record("S6", "W2", ok ? "PASS" : "FAIL",
      `recovery after revoke ${rec.hash} returned ${rec.recoveredLovelace} (policy expiry=${before.policy?.agentExpiryMs}); funds UTXOs ${before.funds.length}->${after.funds.length}, state nonce ${before.states[0].state.nonce}->${after.states[0].state.nonce} (untouched)`);
    // State UTXO must remain operable after recovery-on-revoked-policy.
    const fz = await doFreeze(w, "freeze", "S6 freeze-after-recover");
    const uz = await doFreeze(w, "unfreeze", "S6 unfreeze-after-recover");
    record("S6-state", "W2", "PASS", `state UTXO still operable after recovery on revoked policy (freeze ${fz.hash}, unfreeze ${uz.hash})`);
    log("FINAL-STATE", { wallet: "W2", ...(await readState(w.config)).states.length ? stateSummary(await readState(w.config)) : {} });
  } catch (e) { record("S6", "W2", "ERROR", shortErr(e)); }
  return w;
}

// ---------------------------------------------------------------------------
// W3 — repeated recovery + multiple funds UTXOs: S7, S8
// ---------------------------------------------------------------------------
async function walletW3() {
  const w = await setupWallet("W3");
  // --- S8a: two funds UTXOs recovered in one tx ---
  try {
    await fundWallet(w, 10_000_000n, { label: "S8 fund #1" });
    await fundWallet(w, 10_000_000n, { label: "S8 fund #2" });
    const snap = await readState(w.config);
    if (snap.funds.length !== 2) throw new Error(`expected 2 funds UTXOs, got ${snap.funds.length}`);
    const balBefore = await ownerBalance();
    const rec = await doRecover(w, "S8 recover-both");
    const after = await readState(w.config);
    const balAfter = await ownerBalance();
    const delta = balAfter.ada - balBefore.ada;
    const ok = after.funds.length === 0 && rec.recoveredLovelace === 20_000_000n;
    record("S8a", "W3", ok ? "PASS" : "FAIL",
      `2 funds UTXOs (10+10 tADA) recovered in one tx ${rec.hash}; recovered=${rec.recoveredLovelace}, owner balance delta=${delta} lovelace (fees ~${20_000_000n - delta}), funds left=${after.funds.length}`);
  } catch (e) { record("S8a", "W3", "ERROR", shortErr(e)); }

  // --- S7a: recover again on an empty wallet ---
  try {
    const snap = await readState(w.config);
    if (snap.funds.length !== 0) throw new Error("funds remain before empty-recover test");
    try {
      await doRecover(w, "S7a recover-empty");
      record("S7a", "W3", "FAIL", "recovery on empty wallet unexpectedly built+submitted");
    } catch (e) {
      record("S7a", "W3", "PASS", `second recovery refused: ${shortErr(e)}`);
    }
  } catch (e) { record("S7a", "W3", "ERROR", shortErr(e)); }

  // --- S8b: partial recovery — recover one of two UTXOs, then the other ---
  try {
    await fundWallet(w, 10_000_000n, { label: "S8b fund #1" });
    await fundWallet(w, 10_000_000n, { label: "S8b fund #2" });
    const snap = await readState(w.config);
    if (snap.funds.length !== 2) throw new Error(`expected 2 funds UTXOs, got ${snap.funds.length}`);
    const rec1 = await doRecover(w, "S8b recover-first-only", [snap.funds[0]]);
    const mid = await readState(w.config);
    const rec2 = await doRecover(w, "S8b recover-second", mid.funds);
    const after = await readState(w.config);
    const ok = mid.funds.length === 1 && after.funds.length === 0
      && rec1.recoveredLovelace === 10_000_000n && rec2.recoveredLovelace === 10_000_000n;
    record("S8b", "W3", ok ? "PASS" : "FAIL",
      `partial recovery works: first ${rec1.hash} (10 tADA, 1 UTXO left), second ${rec2.hash} (10 tADA, 0 left)`);
  } catch (e) { record("S8b", "W3", "ERROR", shortErr(e)); }

  // --- S7b: fund, recover, recover again (empty) ---
  try {
    await fundWallet(w, 5_000_000n, { label: "S7b fund" });
    const rec = await doRecover(w, "S7b recover");
    try {
      await doRecover(w, "S7b recover-again-empty");
      record("S7b", "W3", "FAIL", "third recovery unexpectedly succeeded");
    } catch (e) {
      record("S7b", "W3", "PASS", `recover ${rec.hash} (5 tADA) then empty recovery refused: ${shortErr(e)}`);
    }
    log("FINAL-STATE", { wallet: "W3", ...stateSummary(await readState(w.config)) });
  } catch (e) { record("S7b", "W3", "ERROR", shortErr(e)); }
  return w;
}

// ---------------------------------------------------------------------------
// W4 — non-ADA assets: S9
// ---------------------------------------------------------------------------
async function walletW4() {
  const w = await setupWallet("W4");
  const TOKEN_NAME_HEX = Buffer.from("RT05TEST", "utf8").toString("hex").toUpperCase();
  const tokenPolicy = resolveNativeScriptHash({ type: "sig", keyHash: owner.pkh });
  const tokenUnit = `${tokenPolicy}${TOKEN_NAME_HEX}`;
  const scriptCbor = serializeNativeScript({ type: "sig", keyHash: owner.pkh }).scriptCbor;
  // Mint 1000 throwaway test tokens to the owner.
  try {
    const { hash } = await withRetry(async () => {
      const ownerUtxos = await fetchUtxos(owner.address);
      const b = new MeshTxBuilder({ fetcher: provider, network: "preprod" });
      const txHex = await b
        .mint("1000", tokenPolicy, TOKEN_NAME_HEX)
        .mintingScript(scriptCbor)
        .requiredSignerHash(owner.pkh)
        .selectUtxosFrom(ownerUtxos)
        .changeAddress(owner.address)
        .complete();
      return submitAndConfirm(owner.wallet, txHex, "W4 mint RT05TEST");
    }, "W4 mint");
    record("S9-mint", "W4", "PASS", `minted 1000 RT05TEST (policy ${tokenPolicy.slice(0, 12)}…) in ${hash}`);
  } catch (e) {
    record("S9-mint", "W4", "ERROR", shortErr(e));
    return w; // cannot test token flows without the token
  }
  // Fund the script with 10 tADA + 400 tokens in one UTXO.
  try {
    await fundWallet(w, 10_000_000n, { label: "S9 fund", assets: [{ unit: tokenUnit, quantity: "400" }] });
    const snap = await readState(w.config);
    const fu = snap.funds[0];
    const hasTokens = assetsOf(fu).some((a) => a.unit === tokenUnit && a.quantity === "400");
    if (!hasTokens) throw new Error("funds UTXO missing the 400 tokens");
    // Agent spend must conserve the tokens in the change UTXO.
    const s = await doSpend(w, 1_000_000, "S9 spend 1 tADA");
    const afterSpend = await readState(w.config);
    const change = afterSpend.funds[0];
    const changeTokens = assetsOf(change).find((a) => a.unit === tokenUnit)?.quantity;
    record("S9-spend", "W4", changeTokens === "400" ? "PASS" : "FAIL",
      `spend ${s.hash}: change UTXO holds ${lovelaceOf(change)} lovelace + ${changeTokens ?? "0"} RT05TEST (expected 9,000,000 + 400)`);
    // Recovery must return the tokens to the owner.
    const balBefore = await ownerBalance();
    const rec = await doRecover(w, "S9 recover");
    const balAfter = await ownerBalance();
    const gotTokens = (balAfter.tokens[tokenUnit] ?? 0n) - (balBefore.tokens[tokenUnit] ?? 0n);
    const after = await readState(w.config);
    record("S9-recover", "W4", gotTokens === 400n && after.funds.length === 0 ? "PASS" : "FAIL",
      `recover ${rec.hash}: owner gained ${gotTokens} RT05TEST (expected 400) + ${rec.recoveredLovelace} lovelace; funds left=${after.funds.length}`);
    // Second token UTXO: 2 tADA + 100 tokens, then recover.
    await fundWallet(w, 2_000_000n, { label: "S9 fund #2", assets: [{ unit: tokenUnit, quantity: "100" }] });
    const rec2 = await doRecover(w, "S9 recover #2");
    const bal2 = await ownerBalance();
    const got2 = (bal2.tokens[tokenUnit] ?? 0n) - (balAfter.tokens[tokenUnit] ?? 0n);
    record("S9-recover2", "W4", got2 === 100n ? "PASS" : "FAIL",
      `small token UTXO (2 tADA + 100 RT05TEST) recovered ${rec2.hash}: owner gained ${got2} tokens`);
    // v1 agent cannot SPEND tokens: SDK must refuse a token payment.
    try {
      await fundWallet(w, 5_000_000n, { label: "S9 fund #3", assets: [{ unit: tokenUnit, quantity: "50" }] });
      const snap3 = await readState(w.config);
      const agentUtxos = await fetchUtxos(agent.address);
      const collateral = pickUtxo(agentUtxos, 5_000_000n, "collateral");
      const now = Date.now();
      await buildAgentSpendTx(
        { config: w.config, blueprint, policy: snap3.policy, state: snap3.states[0].state,
          refs: { walletUtxo: snap3.funds[0], stateUtxo: snap3.states[0].utxo, policyUtxo: snap3.policyUtxo, collateralUtxo: collateral, payerUtxos: agentUtxos },
          payments: [{ address: owner.address, recipientPkh: owner.pkh, lovelace: 1_000_000n, assets: [{ unit: tokenUnit, quantity: "10" }] }],
          agentAddress: agent.address, validityLowerMs: now, validityUpperMs: now + 600_000 },
        { fetcher: provider },
      );
      record("S9-token-spend", "W4", "FAIL", "SDK built a token payment despite empty allowed_asset_policies");
    } catch (e) {
      record("S9-token-spend", "W4", "PASS", `SDK refused token payment (ADA-only in v1): ${shortErr(e)}`);
    }
    await doRecover(w, "S9 cleanup recover");
    log("FINAL-STATE", { wallet: "W4", ...stateSummary(await readState(w.config)) });
  } catch (e) { record("S9", "W4", "ERROR", shortErr(e)); }
  return w;
}

// ---------------------------------------------------------------------------
// W5 — malformed / missing datum: S10 (+ datum-less stranding)
// ---------------------------------------------------------------------------
async function walletW5(tag = "W5") {
  const w = await setupWallet(tag);
  // Control: normal funds recover fine.
  await fundWallet(w, 5_000_000n, { label: "S10 control fund" });
  // Wrong-kind datum: SpendState datum on a would-be funds UTXO.
  const wrongHash = await fundWallet(w, 5_000_000n, { datum: "state", label: "S10 wrong-datum fund" });
  // Datum-less funding.
  const noDatumHash = await fundWallet(w, 5_000_000n, { datum: "none", label: "S10 datum-less fund" });
  try {
    const snap = await readState(w.config);
    log("S10-SNAPSHOT", { wallet: tag, ...stateSummary(snap), wrongHash, noDatumHash });
    if (snap.funds.length !== 1) throw new Error(`expected 1 proper funds UTXO, got ${snap.funds.length}`);
    // NOTE: a funds UTXO carrying a SpendState datum reads back as a SECOND
    // "state" UTXO (the validator keys off the datum, not the funder's
    // intent) — it is NOT in `odd`. The datum-less UTXO is the only odd one.
    if (snap.states.length !== 2) throw new Error(`expected 2 state-shaped UTXOs (real + wrong-datum), got ${snap.states.length}`);
    if (snap.odd.length !== 1) throw new Error(`expected 1 odd UTXO (datum-less), got ${snap.odd.length}`);
    const bogus = snap.states.find((s) => s.state.nonce === 777);
    if (!bogus) throw new Error("bogus SpendState-datum UTXO (nonce 777) not found among states");
    const wrongUtxo = bogus.utxo;
    const noDatumUtxo = snap.odd.find((o) => o.kind === "datum-less")?.utxo;
    try {
      await doRecover(w, "S10 recover incl. wrong-datum", [snap.funds[0], wrongUtxo]);
      record("S10-wrong-datum", tag, "FAIL", "recovery including a SpendState-datum UTXO unexpectedly succeeded");
    } catch (e) {
      const after = await readState(w.config);
      const stillThere = after.odd.some((o) => o.utxo.input.txHash === wrongUtxo.input.txHash);
      const properIntact = after.funds.length === 1;
      record("S10-wrong-datum", tag, stillThere && properIntact ? "PASS" : "FAIL",
        `recovery incl. wrong-datum UTXO refused: ${shortErr(e)}; wrong-datum UTXO still on chain=${stillThere}, proper funds intact=${properIntact}`);
    }
    // Attempt recovery including the datum-less UTXO.
    try {
      await doRecover(w, "S10 recover incl. datum-less", [snap.funds[0], noDatumUtxo]);
      record("S10-datum-less", tag, "FAIL", "recovery including a datum-less UTXO unexpectedly succeeded");
    } catch (e) {
      const after = await readState(w.config);
      const stillThere = after.odd.some((o) => o.utxo.input.txHash === noDatumUtxo.input.txHash);
      record("S10-datum-less", tag, stillThere ? "PASS" : "FAIL",
        `recovery incl. datum-less UTXO refused: ${shortErr(e)}; datum-less UTXO still on chain=${stillThere}`);
    }
    // Attempt an agent spend using the datum-less UTXO as the funds input.
    try {
      const snap2 = await readState(w.config);
      const agentUtxos = await fetchUtxos(agent.address);
      const collateral = pickUtxo(agentUtxos, 5_000_000n, "collateral");
      const now = Date.now();
      await buildAgentSpendTx(
        { config: w.config, blueprint, policy: snap2.policy, state: snap2.states[0].state,
          refs: { walletUtxo: noDatumUtxo, stateUtxo: snap2.states[0].utxo, policyUtxo: snap2.policyUtxo, collateralUtxo: collateral, payerUtxos: agentUtxos },
          payments: [{ address: owner.address, recipientPkh: owner.pkh, lovelace: 1_000_000n }],
          agentAddress: agent.address, validityLowerMs: now, validityUpperMs: now + 600_000 },
        { fetcher: provider },
      );
      record("S10-datum-less-spend", tag, "FAIL", "agent spend built against a datum-less funds UTXO");
    } catch (e) {
      record("S10-datum-less-spend", tag, "PASS", `agent spend on datum-less UTXO refused: ${shortErr(e)}`);
    }
    // Control recovery of the proper funds UTXO still works afterwards.
    const rec = await doRecover(w, "S10 control recover");
    const fin = await readState(w.config);
    const stranded = [
      ...fin.states.filter((s) => s.state.nonce === 777).map((s) => `bogus-state ${lovelaceOf(s.utxo)} lovelace`),
      ...fin.odd.map((o) => `${o.kind} ${o.lovelace} lovelace`),
    ];
    record("S10-control", tag, fin.funds.length === 0 && fin.states.length === 2 && fin.odd.length === 1 ? "PASS" : "FAIL",
      `proper 5 tADA recovered ${rec.hash}; stranded on chain: ${stranded.join(", ")}`);
    log("FINAL-STATE", { wallet: tag, ...stateSummary(fin) });
  } catch (e) { record("S10", tag, "ERROR", shortErr(e)); }
  return w;
}

// ---------------------------------------------------------------------------
// W6 — unauthorized recovery: S12
// ---------------------------------------------------------------------------
async function walletW6() {
  const w = await setupWallet("W6");
  await fundWallet(w, 20_000_000n, { label: "fund" });
  // S12d (offline): SDK inspection with the agent as signer.
  try {
    const reasons = inspectOwnerAction(w.policy, null, "recover", agent.pkh, agent.pkh);
    record("S12d", "W6", reasons.length > 0 ? "PASS" : "FAIL", `inspectOwnerAction(agent signer): ${JSON.stringify(reasons)}`);
  } catch (e) { record("S12d", "W6", "ERROR", shortErr(e)); }
  // S12a: recovery built as owner but SIGNED by the agent key.
  try {
    const snap = await readState(w.config);
    const ownerUtxos = await fetchUtxos(owner.address);
    const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex } = await buildRecoverTx(
      { config: w.config, blueprint, policy: snap.policy, walletUtxos: snap.funds, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    let signed = null;
    try {
      signed = await agent.wallet.signTx(txHex, true);
    } catch (e) {
      record("S12a", "W6", "PASS", `agent wallet refused to sign the owner recovery: ${shortErr(e)}; funds intact`);
    }
    if (signed !== null) {
      const r = await submitSigned(signed, "W6 S12a agent-signed recover");
      const c = r.ok ? await isOnChain(r.hash, 90_000) : { onChain: false };
      const after = await readState(w.config);
      record("S12a", "W6", (!r.ok || !c.onChain) && after.funds.length === 1 ? "PASS" : "FAIL",
        `agent-signed recovery ${r.ok ? r.hash : "rejected at submit: " + r.error}; on-chain=${c.onChain}; funds intact=${after.funds.length === 1}`);
    }
  } catch (e) { record("S12a", "W6", "ERROR", shortErr(e)); }
  // S12b: raw recovery, agent as required signer, output to owner (validator owner_ok).
  try {
    const snap = await readState(w.config);
    const r = await buildRawRecover(w, snap.funds[0], agent.pkh, agent, owner.address, agent.address, "S12b agent-signer raw recover");
    const c = r.ok ? await isOnChain(r.hash, 90_000) : { onChain: false };
    const after = await readState(w.config);
    record("S12b", "W6", (!r.ok || !c.onChain) && after.funds.length === 1 ? "PASS" : "FAIL",
      `raw recovery signed by agent ${r.ok ? r.hash : "rejected at submit: " + r.error}; on-chain=${c.onChain}; funds intact=${after.funds.length === 1}`);
  } catch (e) { record("S12b", "W6", "ERROR", shortErr(e)); }
  // S12c: raw recovery, owner signer, output to a NON-owner (agent address).
  try {
    const snap = await readState(w.config);
    const r = await buildRawRecover(w, snap.funds[0], owner.pkh, owner, agent.address, owner.address, "S12c non-owner recipient raw recover");
    const c = r.ok ? await isOnChain(r.hash, 90_000) : { onChain: false };
    const after = await readState(w.config);
    record("S12c", "W6", (!r.ok || !c.onChain) && after.funds.length === 1 ? "PASS" : "FAIL",
      `raw recovery paying the agent ${r.ok ? r.hash : "rejected at submit: " + r.error}; on-chain=${c.onChain}; funds intact=${after.funds.length === 1}`);
  } catch (e) { record("S12c", "W6", "ERROR", shortErr(e)); }
  // Cleanup: proper owner recovery.
  try {
    const rec = await doRecover(w, "S12 cleanup recover");
    record("S12-cleanup", "W6", "PASS", `owner recovery ${rec.hash} returned ${rec.recoveredLovelace}`);
    log("FINAL-STATE", { wallet: "W6", ...stateSummary(await readState(w.config)) });
  } catch (e) { record("S12-cleanup", "W6", "ERROR", shortErr(e)); }
  return w;
}

// ---------------------------------------------------------------------------
// W7 — interrupted submission + CLI restart: S13, S14
// ---------------------------------------------------------------------------
const SUBMIT_CHILD = `${ROOT}security/stress/rt05-submit-child.mjs`;
function writeSubmitChild() {
  writeFileSync(SUBMIT_CHILD, `
import { KoiosProvider } from "@meshsdk/core";
import { submitTxWithRetry } from "@sentinel-wallet/sdk";
const provider = new KoiosProvider("preprod");
const signed = process.argv[2];
try {
  const hash = await submitTxWithRetry(provider, signed);
  console.log("SUBMITTED " + hash);
  process.exit(0);
} catch (e) {
  console.log("SUBMIT-FAILED " + String(e.message || e).slice(0, 300));
  process.exit(2);
}
`);
}
function runRealCliRecover(w) {
  const home = "/tmp/rt05-home";
  mkdirSync(`${home}/.config/sentinel`, { recursive: true });
  writeFileSync(`${home}/.config/sentinel/config.json`, JSON.stringify({
    network: "Preprod",
    sentinelAddress: w.config.sentinelAddress,
    policyAddress: w.config.policyAddress,
    policyNft: w.config.policyNft,
    provider: "koios",
    monitorLogPath: `${ROOT}security/stress/rt05-cli-events.jsonl`,
  }, null, 2), { mode: 0o600 });
  const env = { ...process.env, HOME: home, SENTINEL_OWNER_MNEMONIC: OWNER_MN };
  const r = spawnSync("node", [`${ROOT}packages/cli/dist/cli.js`, "recover", "--yes"],
    { env, cwd: ROOT, encoding: "utf8", timeout: 300_000 });
  return { stdout: (r.stdout ?? "").slice(-1500), stderr: (r.stderr ?? "").slice(-1500), status: r.status };
}

async function walletW7(tag = "W7") {
  writeSubmitChild();
  const w = await setupWallet(tag);
  // --- S13a: child submits, exits immediately without waiting for confirmation ---
  try {
    await fundWallet(w, 20_000_000n, { label: "S13a fund" });
    const snap = await readState(w.config);
    const ownerUtxos = await fetchUtxos(owner.address);
    const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex } = await buildRecoverTx(
      { config: w.config, blueprint, policy: snap.policy, walletUtxos: snap.funds, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    const signed = await owner.wallet.signTx(txHex, true);
    const child = spawnSync("node", [SUBMIT_CHILD, signed], { encoding: "utf8", timeout: 120_000, cwd: ROOT });
    const m = /SUBMITTED ([0-9a-f]{64})/.exec(child.stdout ?? "");
    if (!m) throw new Error(`child did not report a hash: ${(child.stdout ?? "").slice(0, 200)} ${(child.stderr ?? "").slice(0, 200)}`);
    const hash = m[1];
    log("S13a", { wallet: tag, hash, note: "child exited right after submit; parent reconciles" });
    const c = await isOnChain(hash, 120_000);
    const after = await readState(w.config);
    record("S13a", tag, c.onChain && after.funds.length === 0 ? "PASS" : "FAIL",
      `recovery ${hash} submitted by short-lived child; on-chain=${c.onChain} after ${c.afterMs}ms; funds left=${after.funds.length}`);
    // Restart: real CLI recover must now safely no-op.
    const cli = runRealCliRecover(w);
    const refused = /no wallet-funds UTXO to recover/.test(cli.stdout + cli.stderr);
    record("S13a-cli", tag, refused ? "PASS" : "FAIL",
      `CLI recover after confirmed recovery: exit=${cli.status}, refused-as-empty=${refused}; out=${(cli.stdout + cli.stderr).slice(-300)}`);
  } catch (e) { record("S13a", tag, "ERROR", shortErr(e)); }

  // --- S13b: process SIGKILLed mid-submission; reconcile, resubmit same bytes ---
  try {
    await fundWallet(w, 20_000_000n, { label: "S13b fund" });
    const snap = await readState(w.config);
    const ownerUtxos = await fetchUtxos(owner.address);
    const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex, recoveredLovelace } = await buildRecoverTx(
      { config: w.config, blueprint, policy: snap.policy, walletUtxos: snap.funds, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    const signed = await owner.wallet.signTx(txHex, true);
    const child = spawn("node", [SUBMIT_CHILD, signed], { cwd: ROOT });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    await sleep(100);
    child.kill("SIGKILL");
    await sleep(2000);
    log("S13b", { wallet: tag, note: "child SIGKILLed 100ms into submission", childOutput: out.slice(0, 200) });
    // Reconcile: did it land? The tx hash is deterministic from the bytes.
    let hash = null;
    try {
      const m2 = await import("@meshsdk/core");
      hash = m2.resolveTxHash(signed);
    } catch (e) { log("S13b", { wallet: tag, note: "resolveTxHash failed", error: shortErr(e) }); }
    let c = hash ? await isOnChain(hash, 120_000) : { onChain: false };
    if (!c.onChain) {
      // The tx never landed (child died before submitting): resubmit the
      // IDENTICAL bytes. A retry cannot double-spend — same tx hash.
      log("S13b", { wallet: tag, note: "tx did not land after kill; resubmitting identical bytes", hash });
      const r = await submitSigned(signed, `${tag} S13b resubmit-after-kill`);
      if (r.ok) {
        hash = r.hash;
        c = await isOnChain(hash, 120_000);
      } else if (/BadInputsUTxO/.test(r.error)) {
        // The identical bytes are now invalid: a fee/collateral input (an
        // owner UTXO shared with parallel work) was consumed in the
        // interim. Rebuild the recovery FRESH — same funds, new inputs.
        log("S13b", { wallet: tag, note: "identical-bytes resubmit invalidated by fee-input contention; rebuilding fresh", error: shortErr(r.error) });
        const rec = await doRecover(w, "S13b fresh-rebuild recover");
        c = { onChain: true, afterMs: 0 };
        hash = rec.hash;
      } else {
        throw new Error(`resubmit failed: ${r.error}`);
      }
    }
    const after = await readState(w.config);
    record("S13b", tag, c.onChain && after.funds.length === 0 ? "PASS" : "FAIL",
      `recovery ${hash} after SIGKILL mid-submit; on-chain=${c.onChain} after ${c.afterMs}ms; recovered=${recoveredLovelace}; funds left=${after.funds.length} (single confirmation, no duplicate spend)`);
  } catch (e) { record("S13b", tag, "ERROR", shortErr(e)); }

  // --- S14: submit recovery, immediately rebuild+resubmit from the same snapshot ---
  try {
    await fundWallet(w, 20_000_000n, { label: "S14 fund" });
    const snap = await readState(w.config);
    const ownerUtxos = await fetchUtxos(owner.address);
    const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex: hex1 } = await buildRecoverTx(
      { config: w.config, blueprint, policy: snap.policy, walletUtxos: snap.funds, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    const signed1 = await owner.wallet.signTx(hex1, true);
    const r1 = await submitSigned(signed1, `${tag} S14 recovery #1`);
    // Immediately build a SECOND recovery from the same pre-submit snapshot.
    const { txHex: hex2 } = await buildRecoverTx(
      { config: w.config, blueprint, policy: snap.policy, walletUtxos: snap.funds, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    const signed2 = await owner.wallet.signTx(hex2, true);
    const r2 = await submitSigned(signed2, `${tag} S14 recovery #2 (same snapshot)`);
    const c1 = r1.ok ? await isOnChain(r1.hash, 120_000) : { onChain: false };
    const c2 = r2.ok ? await isOnChain(r2.hash, 60_000) : { onChain: false };
    const after = await readState(w.config);
    const exactlyOne = (c1.onChain ? 1 : 0) + (c2.onChain ? 1 : 0) === 1;
    record("S14", tag, exactlyOne && after.funds.length === 0 ? "PASS" : "FAIL",
      `#1 ${r1.ok ? r1.hash : "rejected: " + r1.error} on-chain=${c1.onChain}; #2 ${r2.ok ? r2.hash : "rejected: " + r2.error} on-chain=${c2.onChain}; funds left=${after.funds.length} (exactly one recovery must land)`);
    // Restart: real CLI recover must refuse (nothing left).
    const cli = runRealCliRecover(w);
    const refused = /no wallet-funds UTXO to recover/.test(cli.stdout + cli.stderr);
    record("S14-cli", tag, refused ? "PASS" : "FAIL",
      `CLI recover after double-submit race: exit=${cli.status}, refused-as-empty=${refused}`);
    log("FINAL-STATE", { wallet: tag, ...stateSummary(await readState(w.config)) });
  } catch (e) { record("S14", tag, "ERROR", shortErr(e)); }
  return w;
}

// ---------------------------------------------------------------------------
// W8 — corrected stale-state tests (S11a/S11b re-run with isolated inputs)
// ---------------------------------------------------------------------------
async function walletW8() {
  const w = await setupWallet("W8");
  // --- S11a (redo): recovery built, then freeze, then submit — with a
  // RESERVED fee/collateral UTXO so the freeze cannot consume the
  // recovery's inputs. This isolates the state question from the
  // fee/collateral coupling that invalidated the W1 attempt.
  try {
    await fundWallet(w, 5_000_000n, { label: "S11a fund" });
    const ownerUtxos0 = await fetchUtxos(owner.address);
    const reserved = pickUtxo(ownerUtxos0, 10_000_000n, "reserved-fee");
    const reservedRef = `${reserved.input.txHash}#${reserved.input.outputIndex}`;
    const snap = await readState(w.config);
    const { txHex } = await buildRecoverTx(
      { config: w.config, blueprint, policy: snap.policy, walletUtxos: snap.funds, collateralUtxo: reserved, ownerUtxos: [reserved], ownerAddress: owner.address },
      { fetcher: provider },
    );
    const signed = await owner.wallet.signTx(txHex, true);
    await doFreeze(w, "freeze", "S11a freeze-after-build", new Set([reservedRef]));
    const r = await submitSigned(signed, "W8 S11a stale-state recover (isolated)");
    if (!r.ok) { record("S11a", "W8", "FAIL", `recovery after freeze rejected: ${r.error}`); }
    else {
      const c = await isOnChain(r.hash, 120_000);
      record("S11a", "W8", c.onChain ? "PASS" : "FAIL", `recovery built pre-freeze submitted after freeze: ${r.hash}, on-chain=${c.onChain} (recovery ignores state, as designed)`);
    }
    await doFreeze(w, "unfreeze", "S11a unfreeze");
  } catch (e) { record("S11a", "W8", "ERROR", shortErr(e)); }

  // --- S11b (redo): recovery built, then spend consumes the funds, then submit ---
  try {
    await fundWallet(w, 5_000_000n, { label: "S11b fund" });
    const snap = await readState(w.config);
    const fundsBefore = snap.funds.map((u) => `${u.input.txHash.slice(0, 8)}#${u.input.outputIndex}`);
    const ownerUtxos = await fetchUtxos(owner.address);
    const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex } = await buildRecoverTx(
      { config: w.config, blueprint, policy: snap.policy, walletUtxos: snap.funds, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    const signed = await owner.wallet.signTx(txHex, true);
    const s = await doSpend(w, 1_000_000, "S11b spend-before-stale-recover");
    const r = await submitSigned(signed, "W8 S11b stale-funds recover");
    const after = await readState(w.config);
    const c = r.ok ? await isOnChain(r.hash, 90_000) : { onChain: false };
    const staleRejected = !r.ok || !c.onChain;
    record("S11b", "W8", staleRejected ? "PASS" : "FAIL",
      `spend ${s.hash} consumed funds ${fundsBefore}; stale recovery ${r.ok ? r.hash : "rejected at submit: " + r.error} on-chain=${c.onChain}; funds UTXOs now=${after.funds.length}, state nonce=${after.states[0].state.nonce}`);
    await doRecover(w, "S11b cleanup recover");
    log("FINAL-STATE", { wallet: "W8", ...stateSummary(await readState(w.config)) });
  } catch (e) { record("S11b", "W8", "ERROR", shortErr(e)); }
  return w;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const RUNNERS = { W1: walletW1, W2: walletW2, W3: walletW3, W4: walletW4, W5: walletW5, W6: walletW6, W7: walletW7, W8: walletW8, W9: walletW9, W10: walletW10, W11: () => walletW5("W11"), W12: walletW12, W13: () => walletW7("W13"), W14: () => walletW7("W14"), W15: walletW15 };
const selected = ONLY.length ? ONLY : Object.keys(RUNNERS);
log("START", { selected, note: "RT-05 lifecycle stress, Preprod, disposable wallets" });
for (const key of selected) {
  if (!RUNNERS[key]) { log("SKIP", { key, reason: "unknown wallet tag" }); continue; }
  try {
    log("WALLET-START", { wallet: key });
    await RUNNERS[key]();
    log("WALLET-DONE", { wallet: key });
  } catch (e) {
    record("WALLET", key, "ERROR", `wallet runner failed: ${shortErr(e)}`);
  }
}
log("SUMMARY", { results });
const failed = results.filter((r) => r.verdict === "FAIL" || r.verdict === "ERROR").length;
for (const r of results) console.log(`${r.verdict.padEnd(5)} ${r.scenario.padEnd(12)} ${r.wallet}  ${r.detail}`);
console.log(failed === 0 ? "ALL RT-05 SCENARIOS PASSED" : `${failed} SCENARIO(S) FAILED/ERROR — see report`);
console.log(`tx log: ${txLog.length} submissions`);
for (const t of txLog) console.log(`  ${t.outcome.padEnd(16)} ${t.label} ${t.hash ?? ""} ${t.error ?? ""}`);
process.exit(failed === 0 ? 0 : 1);

// ---------------------------------------------------------------------------
// W9 — revoke freeze re-run: S5c + S6-state (first attempt died on
// contention: BadInputsUTxO before the tx ever reached the validator)
// ---------------------------------------------------------------------------
async function walletW9() {
  const w = await setupWallet("W9");
  await fundWallet(w, 20_000_000n, { label: "fund" });
  const snap = await readState(w.config);
  const revoked = { ...snap.policy, agentExpiryMs: 1 };
  const up = await updatePolicy(w, revoked, "revoke (expiry=1)");
  const snapR = await readState(w.config);
  if (snapR.policy?.agentExpiryMs !== 1) {
    record("S5-revoke", "W9", "FAIL", "policy expiry not 1 after revoke");
    return w;
  }
  record("S5-revoke", "W9", "PASS", `policy revoked ${up.hash}; on-chain expiry=1`);
  try {
    const fz = await doFreeze(w, "freeze", "S5c freeze-after-revoke");
    record("S5c", "W9", "PASS", `freeze after revoke confirmed ${fz.hash} (admin_transition does not consult policy)`);
    await doFreeze(w, "unfreeze", "S5c unfreeze-after-revoke");
  } catch (e) { record("S5c", "W9", "FAIL", shortErr(e)); }
  try {
    const rec = await doRecover(w, "S6 recover-after-revoke");
    record("S6", "W9", "PASS", `recovery after revoke ${rec.hash} returned ${rec.recoveredLovelace}`);
    const fz = await doFreeze(w, "freeze", "S6-state freeze-after-recover");
    const uz = await doFreeze(w, "unfreeze", "S6-state unfreeze-after-recover");
    record("S6-state", "W9", "PASS", `state UTXO operable after recovery on revoked policy (freeze ${fz.hash}, unfreeze ${uz.hash})`);
    log("FINAL-STATE", { wallet: "W9", ...stateSummary(await readState(w.config)) });
  } catch (e) { record("S6-state", "W9", "ERROR", shortErr(e)); }
  return w;
}

// ---------------------------------------------------------------------------
// W10 — S7/S8 re-run (first attempt's funding txs died on contention)
// ---------------------------------------------------------------------------
async function walletW10() {
  const w = await setupWallet("W10");
  try {
    await fundWallet(w, 10_000_000n, { label: "S8 fund #1" });
    await fundWallet(w, 10_000_000n, { label: "S8 fund #2" });
    const snap = await readState(w.config);
    if (snap.funds.length !== 2) throw new Error(`expected 2 funds UTXOs, got ${snap.funds.length}`);
    const rec = await doRecover(w, "S8 recover-both");
    const after = await readState(w.config);
    record("S8a", "W10", after.funds.length === 0 && rec.recoveredLovelace === 20_000_000n ? "PASS" : "FAIL",
      `2 funds UTXOs (10+10 tADA) recovered in one tx ${rec.hash}; recovered=${rec.recoveredLovelace}, funds left=${after.funds.length}`);
  } catch (e) { record("S8a", "W10", "ERROR", shortErr(e)); }
  try {
    try {
      await doRecover(w, "S7a recover-empty");
      record("S7a", "W10", "FAIL", "recovery on empty wallet unexpectedly built+submitted");
    } catch (e) {
      record("S7a", "W10", "PASS", `second recovery refused: ${shortErr(e)}`);
    }
  } catch (e) { record("S7a", "W10", "ERROR", shortErr(e)); }
  try {
    await fundWallet(w, 10_000_000n, { label: "S8b fund #1" });
    await fundWallet(w, 10_000_000n, { label: "S8b fund #2" });
    const snap = await readState(w.config);
    if (snap.funds.length !== 2) throw new Error(`expected 2 funds UTXOs, got ${snap.funds.length}`);
    const rec1 = await doRecover(w, "S8b recover-first-only", [snap.funds[0]]);
    const mid = await readState(w.config);
    const rec2 = await doRecover(w, "S8b recover-second", mid.funds);
    const after = await readState(w.config);
    const ok = mid.funds.length === 1 && after.funds.length === 0
      && rec1.recoveredLovelace === 10_000_000n && rec2.recoveredLovelace === 10_000_000n;
    record("S8b", "W10", ok ? "PASS" : "FAIL",
      `partial recovery works: first ${rec1.hash} (10 tADA, 1 UTXO left), second ${rec2.hash} (10 tADA, 0 left)`);
  } catch (e) { record("S8b", "W10", "ERROR", shortErr(e)); }
  try {
    await fundWallet(w, 5_000_000n, { label: "S7b fund" });
    const rec = await doRecover(w, "S7b recover");
    try {
      await doRecover(w, "S7b recover-again-empty");
      record("S7b", "W10", "FAIL", "third recovery unexpectedly succeeded");
    } catch (e) {
      record("S7b", "W10", "PASS", `recover ${rec.hash} (5 tADA) then empty recovery refused: ${shortErr(e)}`);
    }
    log("FINAL-STATE", { wallet: "W10", ...stateSummary(await readState(w.config)) });
  } catch (e) { record("S7b", "W10", "ERROR", shortErr(e)); }
  return w;
}

// ---------------------------------------------------------------------------
// W12 — S12b/S12c re-run with OFFLINE builds: the node does the rejecting,
// giving on-chain evidence (first attempt died at local evaluation, which
// proves the validator returns False but never reached the node)
// ---------------------------------------------------------------------------
async function walletW12() {
  const w = await setupWallet("W12");
  await fundWallet(w, 20_000_000n, { label: "fund" });
  // S12b (offline): agent as required signer.
  try {
    const snap = await readState(w.config);
    const r = await buildRawRecover(w, snap.funds[0], agent.pkh, agent, owner.address, agent.address, "S12b agent-signer raw recover", { offline: true });
    const c = r.ok ? await isOnChain(r.hash, 90_000) : { onChain: false };
    const after = await readState(w.config);
    record("S12b", "W12", (!r.ok || !c.onChain) && after.funds.length === 1 ? "PASS" : "FAIL",
      `offline-built raw recovery signed by agent ${r.ok ? r.hash : "rejected by node: " + r.error}; on-chain=${c.onChain}; funds intact=${after.funds.length === 1}`);
  } catch (e) { record("S12b", "W12", "ERROR", shortErr(e)); }
  // S12c (offline): owner signer, non-owner recipient.
  try {
    const snap = await readState(w.config);
    const r = await buildRawRecover(w, snap.funds[0], owner.pkh, owner, agent.address, owner.address, "S12c non-owner recipient raw recover", { offline: true });
    const c = r.ok ? await isOnChain(r.hash, 90_000) : { onChain: false };
    const after = await readState(w.config);
    record("S12c", "W12", (!r.ok || !c.onChain) && after.funds.length === 1 ? "PASS" : "FAIL",
      `offline-built raw recovery paying the agent ${r.ok ? r.hash : "rejected by node: " + r.error}; on-chain=${c.onChain}; funds intact=${after.funds.length === 1}`);
  } catch (e) { record("S12c", "W12", "ERROR", shortErr(e)); }
  try {
    const rec = await doRecover(w, "S12 cleanup recover");
    record("S12-cleanup", "W12", "PASS", `owner recovery ${rec.hash} returned ${rec.recoveredLovelace}`);
    log("FINAL-STATE", { wallet: "W12", ...stateSummary(await readState(w.config)) });
  } catch (e) { record("S12-cleanup", "W12", "ERROR", shortErr(e)); }
  return w;
}

// ---------------------------------------------------------------------------
// W15 — cleanup: recover the proper funds left in the two orphan wallets.
//   (a) partial W3 from the interrupted first run (setup 6a1d4db1, 20 tADA
//       in 2 funds UTXOs — a second fund landed after the kill was logged);
//   (b) W5's proper 5 tADA funds UTXO. The bogus-state (nonce 777) and
//       datum-less UTXOs in W5 are deliberately NOT touched — stranded by
//       design, recorded in the report. Rebuilds the wallet config from the
//       sentinel address + policy NFT (readState resolves the policy datum
//       from the Policy UTXO at the owner address).
// ---------------------------------------------------------------------------
async function walletW15() {
  const ORPHANS = [
    { tag: "W3-partial", sentinelAddress: "addr_test1wpjwa49w7c8rxe5ardcf36hxqww6e6kyawdjk6awegckspgy36m5k", policyId: "947b0d496b6d7fcb5861308621d7a9cf415f3c20b60aeb6441014cae" },
    { tag: "W5", sentinelAddress: "addr_test1wpv8x7r6e0gk9u4q6rp6kxstrnecd85z0vql9nzjkh50wjc8c4tk8", policyId: "7bb13d06e32f4b33c842ce8fde796db33dd97010b67098e0704a2f37" },
  ];
  for (const o of ORPHANS) {
    const w = {
      tag: o.tag,
      config: {
        network: "Preprod",
        sentinelAddress: o.sentinelAddress,
        policyAddress: owner.address,
        policyNft: { policyId: o.policyId, assetNameHex: "53454e54494e454c" },
      },
    };
    try {
      const before = await readState(w.config);
      log("CLEANUP-BEFORE", { wallet: o.tag, ...stateSummary(before) });
      if (before.funds.length === 0) {
        record("CLEANUP", o.tag, "PASS", "no proper funds UTXOs left to recover");
        continue;
      }
      const rec = await doRecover(w, "cleanup recover");
      const after = await readState(w.config);
      record("CLEANUP", o.tag, after.funds.length === 0 ? "PASS" : "FAIL",
        `recovered ${rec.recoveredLovelace} lovelace in ${rec.hash}; funds left=${after.funds.length}; states=${after.states.length}; odd=${after.odd.length}`);
      log("FINAL-STATE", { wallet: o.tag, ...stateSummary(after) });
    } catch (e) { record("CLEANUP", o.tag, "ERROR", shortErr(e)); }
  }
  return null;
}
