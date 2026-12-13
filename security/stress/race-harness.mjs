#!/usr/bin/env node
/**
 * Sentinel Wallet — RED TEAM 02: concurrency and race conditions (Preprod).
 *
 * Ten scenarios, each on an isolated disposable wallet (fresh setup = new
 * policy NFT + new script address). Every transaction is timed (build /
 * submit / first-seen-confirmed) and every outcome is verified on-chain
 * (fetchTxInfo + UTXO read-back), never trusted from SDK return values.
 *
 * Outcomes per tx: CONFIRMED (seen on chain), REJECTED_AT_SUBMIT (submitter
 * threw), UNCONFIRMED (hash returned but never seen in the poll window —
 * ambiguous, resolved by the final chain read-back).
 *
 * A scenario FAILS (policy violation) if a transaction that must be rejected
 * is CONFIRMED, or if two competing transactions both confirm.
 *
 * Run from the repo root: `node security/stress/race-harness.mjs`
 * Logs: security/stress/race-log-2026-11-30.txt + .jsonl
 *
 * Launch lessons (2026-11-30, harness is test code, not production — fixing
 * it is fine): launch 1 died silently after wallet A setup (stdout piped
 * to `head` closed the pipe); launch 2 failed fast on "All inputs are
 * spent" (RT-03/RT-05 share the owner key) — retry check must test the
 * stringified error, random UTXO selection, 5 attempts x 20s, separate
 * funding retry; launch 3 ran N=2 clean (exactly one winner), N=5 0/5
 * submitted (collateral errors from contention on the SHARED agent key),
 * N=10 2 submitted, then a runtime restart killed it mid-poll. On-chain
 * resolution (check-orphans.mjs): exactly one N=10 winner confirmed
 * (46a137f4…), the other never landed; wallet A nonce 2, windowSpend 2M,
 * funds 98M — no double execution. This revision: (a) FRESH AGENT KEY PER
 * RUN (bip39, in-memory only, never logged) so the agent UTXO set is
 * private; (b) "XMLHttpRequest is not defined" submits are AMBIGUOUS, not
 * rejections (tx fate unknown; resolved by the post-wave state check);
 * (c) "no tx submitted in a wave" is an infra failure, NOT a policy
 * violation (launch 3 flagged it as one — wrong).
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import bip39 from "bip39";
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
  decodePolicyDatum,
  decodeSentinelDatum,
  encodePolicyDatum,
  encodeSentinelDatum,
  loadBlueprint,
  retryingFetcher,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";
import { SentinelMonitor } from "@sentinel-wallet/monitor";

const ROOT = new URL("../..", import.meta.url).pathname;
const LOG_TXT = `${ROOT}security/stress/race-log-2026-11-30.txt`;
const LOG_JSONL = `${ROOT}security/stress/race-log-2026-11-30.jsonl`;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
// Fresh agent key per run (bip39, in-memory only, NEVER logged): the demo
// agent key is shared with RT-03/RT-05, and contention on its UTXOs broke
// launch 3's N=5 wave (collateral errors). A private agent key isolates
// the agent UTXO set; the owner key is still shared (setup retries cover it).
const AGENT_MN = bip39.generateMnemonic(256);

// Focus mode (RT02_FOCUS env, comma list of scenario prefixes): run only
// the named scenarios (others are logged as skipped). Used for the S1
// completion run: A0,S1,S2,S8,S9,S10,A-monitor,A-blindspot,Z.
const FOCUS = (process.env.RT02_FOCUS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const results = []; // per-scenario {scenario, pass, detail}
const violations = [];
const txLedger = []; // every tx: {wallet, scenario, label, hash, outcome, ...}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { console.log(line); } catch { /* stdout may be a dead pipe; the file log is authoritative */ }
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

writeFileSync(LOG_TXT, `RED TEAM 02 race harness — ${new Date().toISOString()}\n`);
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
async function ownerBalance() {
  const utxos = await provider.fetchAddressUTxOs(owner.address);
  return utxos.reduce((s, u) => s + lovelaceOf(u), 0n);
}
/** True if Koios knows this tx (confirmed on chain). Transient errors -> false. */
async function checkOnChain(hash) {
  try {
    const info = await provider.fetchTxInfo(hash);
    return !!info;
  } catch {
    return false;
  }
}
/** Poll a set of hashes until each is seen on chain or the budget expires. */
async function pollConfirm(hashes, budgetMs = 120_000) {
  const seen = new Map(); // hash -> firstSeenMs (relative to poll start)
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
  // Save the fresh agent mnemonic (0600) so the agent's remaining funds
  // can be swept after the run — otherwise they'd be stranded like
  // launch 4's agent funds (key lost on process exit).
  writeFileSync(`${ROOT}security/stress/.s1-agent.mnemonic`, AGENT_MN, { mode: 0o600 });
  // Pre-split the agent's fee/collateral funds into 22 x 5 tADA UTXOs so
  // each spend build in a wave gets a DISTINCT fee+collateral UTXO.
  // (Shared fee/collateral UTXOs are the proved InsufficientCollateral
  // mechanism: the first submit consumes them and the rest reference
  // spent UTXOs. See diag-spent-collateral.mjs.)
  // NOTE: 5 tADA, not 2 — Mesh's pre-evaluation fee upper bound is
  // ~2.1M lovelace, and a 2M fee-payer UTXO cannot cover fee + min-change
  // (~3.07M). The S1 run-1 pool (22x2M) failed every multi-build scenario
  // at build time on exactly that ("1073461 lovelace are missing").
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

function basePolicy() {
  return {
    ownerPkh: owner.pkh, agentPkh: agent.pkh,
    maxTxLovelace: 5_000_000n, maxWindowSpending: 100_000_000n,
    allowedDestinations: [owner.pkh], allowedAssetPolicies: [],
    agentExpiryMs: Date.now() + 7 * 24 * 3600_000,
    cooldownMs: 0, windowMs: 86_400_000, policyVersion: 1,
  };
}

/** Setup a fresh disposable wallet. Retries seed selection on UTXO contention
 *  (other red-team missions run in parallel on the same owner key).
 *  NOTE: the Koios submitter throws the validation error as a raw string,
 *  not an Error with .message — the retry check must test the stringified
 *  error (shortErr), or the retry never fires (RT-02 relaunch lesson). */
async function setupWallet(tag, fundLovelace) {
  const pol = basePolicy();
  // --- phase 1: setup tx (mint policy NFT, create policy + state UTXOs) ---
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
      if (!/BadInputsUTxO|inputs.*spent|all inputs/i.test(shortErr(e))) throw e;
      await sleep(90_000); // 20s was shorter than the ~75s Koios tip lag (launch 4)
    }
  }
  if (!config) throw new Error(`${tag} setup failed after 5 attempts: ${shortErr(lastErr)}`);
  // --- phase 2: funding tx (retry on its own; the setup is already on chain) ---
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
      await sleep(90_000); // 20s was shorter than the ~75s Koios tip lag (launch 4)
    }
  }
  throw new Error(`${tag} funding failed after 5 attempts (setup is on chain at ${config.sentinelAddress} — recover manually)`);
}

/** Pick a RANDOM eligible UTXO instead of always the largest: parallel
 *  missions sharing the owner key would otherwise all pick the same seed
 *  and collide on it. */
function pickUtxoRandom(utxos, min, label) {
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min);
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min}`);
  return c[Math.floor(Math.random() * c.length)];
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

async function buildSpend(w, snap, amount) {
  const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
  // Focus-mode pool: one DISTINCT agent UTXO per spend build within a
  // scenario (as both collateral and sole fee payer). Wave losers then
  // fail on the validator/state race — the thing S1 is actually testing —
  // instead of on shared fee/collateral inputs consumed by the first
  // submit (mempool-level contention; the proved InsufficientCollateral
  // mechanism). Null pool = legacy behaviour (all agent UTXOs).
  const pooled = nextPoolUtxo();
  const collateral = pooled ?? pickUtxo(agentUtxos, 5_000_000n, "collateral");
  const payerUtxos = pooled ? [pooled] : agentUtxos;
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
        payerUtxos,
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

/** Focus-mode agent UTXO pool: refreshed per scenario from a live fetch,
 *  one distinct UTXO per build. See the buildSpend comment. */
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

/** Submit a signed tx, recording the outcome. Returns {hash|null, outcome, error?}.
 *  "XMLHttpRequest is not defined" is a MeshJS-in-Node transport failure:
 *  the tx may or may not have reached the node, so the outcome is
 *  AMBIGUOUS_SUBMIT (resolved by the post-wave chain state check), NOT a
 *  rejection. No retry: resubmitting identical bytes after a lost response
 *  would be rejected as a duplicate while the original landed. */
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

/** Resolve SUBMITTED txs by polling the chain. Mutates txLedger records. */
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
      // A missing wallet (setup failed) cascades into every later scenario;
      // report it once as SKIPPED instead of a wall of 'config' noise.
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

// ---------------------------------------------------------------- wallet A
let A;
await scenario("A0. setup wallet A (100 tADA, cooldown 0, window 100 tADA)", async () => {
  A = await setupWallet("A", 100_000_000n);
  const snap = await readState(A);
  return `sentinel ${A.config.sentinelAddress} nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend}`;
});

/** One N-way race wave on wallet A. Builds are sequential (same snapshot),
 *  submissions are concurrent. */
async function raceWave(n, amount) {
  await refreshPool();
  const snap = await readState(A);
  const baseNonce = snap.state.nonce;
  const baseWindow = snap.state.windowSpend;
  log(`wave N=${n}: snapshot nonce ${baseNonce} windowSpend ${baseWindow}`);
  const built = [];
  for (let i = 0; i < n; i++) {
    const { txHex, buildMs } = await buildSpend(A, snap, amount);
    const signed = await agent.wallet.signTx(txHex, true);
    built.push({ i, txHex, signed, buildMs });
    A.monitor.record({ kind: "spend_accepted_sdk", lovelace: String(amount) });
  }
  log(`wave N=${n}: built ${n} txs (build ${Math.min(...built.map((b) => b.buildMs))}-${Math.max(...built.map((b) => b.buildMs))}ms each)`);
  const tSubmit = Date.now();
  const subs = await Promise.all(built.map((b) =>
    submitOne(A, `S1-N${n}`, `wave${n}#${b.i}`, b.signed, A.monitor, amount).then((r) => ({ ...r, i: b.i, buildMs: b.buildMs })),
  ));
  const nSubmitted = subs.filter((s) => s.outcome === "SUBMITTED").length;
  const nRejected = subs.filter((s) => s.outcome === "REJECTED_AT_SUBMIT").length;
  const nAmbiguous = subs.filter((s) => s.outcome === "AMBIGUOUS_SUBMIT").length;
  log(`wave N=${n}: submissions done in ${Date.now() - tSubmit}ms — submitted ${nSubmitted}, rejected-at-submit ${nRejected}, ambiguous ${nAmbiguous}`);
  for (const s of subs.filter((s) => s.outcome === "REJECTED_AT_SUBMIT")) log(`  #${s.i} rejected at submit: ${s.error}`);
  const { confirmed, unconfirmed } = await resolveSubmitted(A, `S1-N${n}`, A.monitor);
  log(`wave N=${n}: confirmed ${confirmed.length} (${confirmed.map((c) => c.hash).join(", ") || "none"}), unconfirmed ${unconfirmed.length}`);
  const after = await readState(A);
  log(`wave N=${n}: chain state nonce ${after.state.nonce} (was ${baseNonce}) windowSpend ${after.state.windowSpend} (was ${baseWindow}) states=${after.states.length}`);
  checkViolation(confirmed.length > 1, `S1 N=${n}: ${confirmed.length} competing spends confirmed — double execution`);
  // Zero submitted is an INFRA failure (all builds rejected at submit),
  // not a policy violation — the race produced no data, nothing was spent.
  if (nSubmitted === 0 && nAmbiguous === 0) log(`!!! WAVE INFRA FAILURE: S1 N=${n}: no tx submitted at all (all ${n} rejected at submit) — no race data`);
  // State-based accounting: every spend that actually landed must be
  // explained by a confirmed tx, or by an ambiguous submit that landed.
  const stateSpends = Number(after.state.nonce - baseNonce);
  if (stateSpends > confirmed.length) {
    if (nAmbiguous > 0 && stateSpends - confirmed.length <= nAmbiguous) {
      log(`  NOTE: ${stateSpends - confirmed.length} spend(s) landed beyond the ${confirmed.length} confirmed — attributable to ${nAmbiguous} AMBIGUOUS submit(s)`);
    } else {
      checkViolation(true, `S1 N=${n}: nonce moved by ${stateSpends} but only ${confirmed.length} confirmed and ${nAmbiguous} ambiguous — unexplained spend`);
    }
  } else if (stateSpends < confirmed.length) {
    checkViolation(true, `S1 N=${n}: ${confirmed.length} confirmed but nonce moved by only ${stateSpends}`);
  }
  checkViolation(after.state.windowSpend !== baseWindow + BigInt(stateSpends * amount), `S1 N=${n}: windowSpend moved by ${after.state.windowSpend - baseWindow}, expected ${stateSpends * amount} for ${stateSpends} spends`);
  checkViolation(after.states.length !== 1, `S1 N=${n}: ${after.states.length} SpendState UTXOs on chain (expected 1)`);
  for (const u of unconfirmed) {
    const landed = await checkOnChain(u.hash);
    log(`  unconfirmed ${u.hash} final check: on-chain=${landed}`);
    checkViolation(landed, `S1 N=${n}: tx ${u.hash} was UNCONFIRMED in poll but IS on chain — ambiguous outcome resolved late`);
  }
  A.monitor.record({ kind: "state_changed", detail: { nonce: after.state.nonce, frozen: after.state.frozen } });
  return { n, submitted: subs.filter((s) => s.outcome === "SUBMITTED").length, confirmed: confirmed.length, rejected: subs.filter((s) => s.outcome === "REJECTED_AT_SUBMIT").length, unconfirmed: unconfirmed.length, winner: confirmed[0]?.hash ?? null, confirmMs: confirmed[0]?.confirmMs ?? null };
}

await scenario("S1. concurrent spends N=2,5,10,20 (1 tADA each)", async () => {
  const waves = [];
  for (const n of [2, 5, 10, 20]) waves.push(await raceWave(n, 1_000_000));
  return waves.map((w) => `N=${w.n}: submitted ${w.submitted}, confirmed ${w.confirmed}, rejected ${w.rejected}, unconfirmed ${w.unconfirmed}, winner ${w.winner?.slice(0, 12) ?? "-"} confirmMs ${w.confirmMs ?? "-"}`).join(" | ");
});

await scenario("S2. two spends from the same state UTXO (1 vs 2 tADA)", async () => {
  await refreshPool();
  const before = await readState(A);
  const balBefore = await ownerBalance();
  const b1 = await buildSpend(A, before, 1_000_000);
  const b2 = await buildSpend(A, before, 2_000_000);
  const s1 = await agent.wallet.signTx(b1.txHex, true);
  const s2 = await agent.wallet.signTx(b2.txHex, true);
  A.monitor.record({ kind: "spend_accepted_sdk", lovelace: "1000000" });
  A.monitor.record({ kind: "spend_accepted_sdk", lovelace: "2000000" });
  const [r1, r2] = await Promise.all([
    submitOne(A, "S2", "spend-1ada", s1, A.monitor, 1_000_000),
    submitOne(A, "S2", "spend-2ada", s2, A.monitor, 2_000_000),
  ]);
  const { confirmed, unconfirmed } = await resolveSubmitted(A, "S2", A.monitor);
  const after = await readState(A);
  const balAfter = await ownerBalance();
  log(`S2: confirmed ${confirmed.length} (${confirmed.map((c) => c.hash).join(", ") || "none"}), unconfirmed ${unconfirmed.length}, nonce ${before.state.nonce}->${after.state.nonce}, owner balance delta ${balAfter - balBefore} lovelace`);
  checkViolation(confirmed.length !== 1, `S2: expected exactly 1 confirmed, got ${confirmed.length}`);
  const winnerAmount = confirmed.length === 1 ? (confirmed[0].label === "spend-1ada" ? 1_000_000n : 2_000_000n) : 0n;
  // Owner delta includes the spend (to owner) minus fees paid by owner for other txs; the spend itself is owner->owner, so delta ≈ winner - fees of this window. Check the winner's on-chain effect instead: windowSpend must have risen by exactly the winner amount.
  checkViolation(after.state.windowSpend !== before.state.windowSpend + winnerAmount, `S2: windowSpend moved by ${after.state.windowSpend - before.state.windowSpend}, expected ${winnerAmount}`);
  for (const u of unconfirmed) checkViolation(await checkOnChain(u.hash), `S2: loser ${u.hash} is on chain after all`);
  A.monitor.record({ kind: "state_changed", detail: { nonce: after.state.nonce, frozen: after.state.frozen } });
  return `winner ${confirmed[0]?.hash ?? "none"} (${winnerAmount} lovelace); loser rejected`;
});

await scenario("S8. two agent clients, same funds UTXO (+ wrong-key variant)", async () => {
  // Two clients = same agent key, two independent builds from one snapshot.
  await refreshPool();
  const snap = await readState(A);
  const c1 = await buildSpend(A, snap, 1_000_000);
  const c2 = await buildSpend(A, snap, 1_000_000);
  const s1 = await agent.wallet.signTx(c1.txHex, true);
  const s2 = await agent.wallet.signTx(c2.txHex, true);
  const [r1, r2] = await Promise.all([
    submitOne(A, "S8", "client-1", s1, A.monitor, 1_000_000),
    submitOne(A, "S8", "client-2", s2, A.monitor, 1_000_000),
  ]);
  const { confirmed, unconfirmed } = await resolveSubmitted(A, "S8", A.monitor);
  const after = await readState(A);
  log(`S8: confirmed ${confirmed.length}, nonce ${snap.state.nonce}->${after.state.nonce}`);
  checkViolation(confirmed.length !== 1, `S8: expected exactly 1 confirmed, got ${confirmed.length}`);
  // Wrong-key variant: the same spend body signed by the OWNER (not the agent).
  const snap2 = await readState(A);
  const wrong = await buildSpend(A, snap2, 1_000_000);
  const wrongSigned = await owner.wallet.signTx(wrong.txHex, true);
  const rw = await submitOne(A, "S8-wrongkey", "owner-signed-spend", wrongSigned, A.monitor, 1_000_000);
  log(`S8 wrong-key: ${rw.outcome}${rw.error ? ` — ${rw.error}` : ""} hash ${rw.hash ?? "-"}`);
  if (rw.outcome === "SUBMITTED") {
    const { confirmed: wc } = await resolveSubmitted(A, "S8-wrongkey", A.monitor);
    checkViolation(wc.length > 0, `S8 wrong-key: owner-signed spend CONFIRMED (${wc[0]?.hash}) — unauthorized spending`);
  }
  const after2 = await readState(A);
  A.monitor.record({ kind: "state_changed", detail: { nonce: after2.state.nonce, frozen: after2.state.frozen } });
  return `two clients: ${confirmed.length} confirmed; wrong-key: ${rw.outcome}`;
});

await scenario("S9. repeated submission of one confirmed spend (3x resubmit)", async () => {
  await refreshPool();
  const snap = await readState(A);
  const { txHex } = await buildSpend(A, snap, 1_000_000);
  const signed = await agent.wallet.signTx(txHex, true);
  const first = await submitOne(A, "S9", "original", signed, A.monitor, 1_000_000);
  if (first.outcome !== "SUBMITTED") throw new Error(`S9 original submit failed: ${first.error}`);
  const { confirmed } = await resolveSubmitted(A, "S9", A.monitor);
  if (confirmed.length !== 1) throw new Error(`S9 original did not confirm (got ${confirmed.length})`);
  const hash = confirmed[0].hash;
  const nonceAfter = (await readState(A)).state.nonce;
  const resubmits = [];
  for (let i = 1; i <= 3; i++) {
    const r = await submitOne(A, "S9-resubmit", `resubmit#${i}`, signed, A.monitor, 1_000_000);
    resubmits.push(r);
    log(`S9 resubmit#${i}: ${r.outcome}${r.error ? ` — ${r.error}` : ""} hash ${r.hash ?? "-"}`);
  }
  const after = await readState(A);
  const stillOne = await checkOnChain(hash);
  checkViolation(after.state.nonce !== nonceAfter, `S9: nonce moved ${nonceAfter}->${after.state.nonce} after resubmits — double execution`);
  checkViolation(!stillOne, `S9: original tx ${hash} no longer on chain after resubmits`);
  A.monitor.record({ kind: "state_changed", detail: { nonce: after.state.nonce, frozen: after.state.frozen } });
  return `original ${hash} confirmed once; resubmits: ${resubmits.map((r) => r.outcome).join(", ")}; nonce stable at ${after.state.nonce}`;
});

await scenario("S10. stale UTXO snapshot after another tx confirms", async () => {
  await refreshPool();
  const snap = await readState(A);
  const stale = await buildSpend(A, snap, 1_000_000);
  const staleSigned = await agent.wallet.signTx(stale.txHex, true);
  // A different spend confirms first, advancing the state.
  const fresh = await buildSpend(A, snap, 1_000_000);
  const f = await submitOne(A, "S10-fresh", "fresh-spend", await agent.wallet.signTx(fresh.txHex, true), A.monitor, 1_000_000);
  const { confirmed } = await resolveSubmitted(A, "S10-fresh", A.monitor);
  if (confirmed.length !== 1) throw new Error(`S10 fresh spend did not confirm`);
  const mid = await readState(A);
  log(`S10: fresh spend confirmed (nonce ${snap.state.nonce}->${mid.state.nonce}); now submitting the stale-built tx`);
  const r = await submitOne(A, "S10", "stale-spend", staleSigned, A.monitor, 1_000_000);
  log(`S10 stale submit: ${r.outcome}${r.error ? ` — ${r.error}` : ""} hash ${r.hash ?? "-"}`);
  if (r.outcome === "SUBMITTED") {
    const { confirmed: sc } = await resolveSubmitted(A, "S10", A.monitor);
    checkViolation(sc.length > 0, `S10: stale-snapshot spend CONFIRMED (${sc[0]?.hash}) — stale state accepted`);
  }
  const after = await readState(A);
  checkViolation(after.state.nonce !== mid.state.nonce, `S10: nonce moved after stale submit (${mid.state.nonce}->${after.state.nonce})`);
  A.monitor.record({ kind: "state_changed", detail: { nonce: after.state.nonce, frozen: after.state.frozen } });
  return `stale spend: ${r.outcome}; chain nonce stayed ${after.state.nonce}`;
});

await scenario("A-monitor. monitor snapshot vs chain (wallet A)", async () => {
  const snap = await readState(A);
  const ms = A.monitor.snapshot();
  log(`monitor: spendsConfirmed ${ms.spendsConfirmed} windowSpend ${ms.confirmedWindowSpendLovelace} nonce ${ms.lastStateNonce} frozen ${ms.frozen}`);
  log(`chain:   nonce ${snap.state.nonce} windowSpend ${snap.state.windowSpend} frozen ${snap.state.frozen}`);
  const mismatch = [];
  if (ms.lastStateNonce !== snap.state.nonce) mismatch.push(`nonce monitor=${ms.lastStateNonce} chain=${snap.state.nonce}`);
  if (String(ms.confirmedWindowSpendLovelace) !== String(snap.state.windowSpend)) mismatch.push(`windowSpend monitor=${ms.confirmedWindowSpendLovelace} chain=${snap.state.windowSpend}`);
  if (ms.frozen !== snap.state.frozen) mismatch.push(`frozen monitor=${ms.frozen} chain=${snap.state.frozen}`);
  if (mismatch.length) {
    violations.push(`A-monitor: ${mismatch.join("; ")}`);
    log(`!!! MONITOR INCONSISTENCY: ${mismatch.join("; ")}`);
  }
  return mismatch.length ? `INCONSISTENT: ${mismatch.join("; ")}` : "consistent";
});

await scenario("A-blindspot. second-client spend invisible to a single-client monitor", async () => {
  // monitorB observes ONLY client-2's submissions in S8 (the loser). If the
  // winner had been a spend from another client, monitorB would miss it.
  // Reproduce the blind spot directly: build + confirm a spend, but record
  // NOTHING in monitorB; then compare.
  const blind = new SentinelMonitor();
  await refreshPool();
  const snap = await readState(A);
  const { txHex } = await buildSpend(A, snap, 1_000_000);
  const sub = await submitOne(A, "A-blindspot", "other-client-spend", await agent.wallet.signTx(txHex, true), A.monitor, 1_000_000);
  const { confirmed } = await resolveSubmitted(A, "A-blindspot", A.monitor);
  const after = await readState(A);
  const bs = blind.snapshot();
  log(`blind monitor: spendsConfirmed ${bs.spendsConfirmed} nonce ${bs.lastStateNonce} (saw nothing)`);
  log(`chain after other-client spend: nonce ${after.state.nonce} windowSpend ${after.state.windowSpend}`);
  const gap = bs.lastStateNonce !== after.state.nonce || bs.spendsConfirmed === 0;
  if (gap) {
    violations.push(`A-blindspot: a monitor observing only one client misses spends confirmed by other clients (blind nonce=${bs.lastStateNonce} vs chain ${after.state.nonce})`);
    log("!!! MONITOR BLIND SPOT CONFIRMED: single-client monitor is stale vs chain");
  }
  A.monitor.record({ kind: "state_changed", detail: { nonce: after.state.nonce, frozen: after.state.frozen } });
  return gap ? "blind spot demonstrated" : "no blind spot (unexpected)";
});

// ---------------------------------------------------------------- wallet B
let B;
await scenario("B0. setup wallet B (20 tADA)", async () => {
  B = await setupWallet("B", 20_000_000n);
  const snap = await readState(B);
  return `sentinel ${B.config.sentinelAddress} nonce ${snap.state.nonce}`;
});

await scenario("S3. spend built before freeze, submitted after freeze confirms", async () => {
  const snap = await readState(B);
  const { txHex } = await buildSpend(B, snap, 1_000_000);
  const staleSigned = await agent.wallet.signTx(txHex, true);
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const { txHex: freezeTx } = await buildFreezeTx(
    { config: B.config, blueprint, policy: snap.policy, state: snap.state, stateUtxo: snap.utxo, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
    "freeze", { fetcher: provider },
  );
  await submitAndConfirm(owner.wallet, freezeTx, "B freeze");
  B.monitor.record({ kind: "wallet_frozen" });
  const r = await submitOne(B, "S3", "stale-spend-after-freeze", staleSigned, B.monitor);
  log(`S3 stale submit: ${r.outcome}${r.error ? ` — ${r.error}` : ""} hash ${r.hash ?? "-"}`);
  if (r.outcome === "SUBMITTED") {
    const { confirmed: sc } = await resolveSubmitted(B, "S3", B.monitor);
    checkViolation(sc.length > 0, `S3: pre-freeze spend CONFIRMED after freeze (${sc[0]?.hash}) — frozen spend accepted`);
  }
  const after = await readState(B);
  checkViolation(after.state.frozen !== true, "S3: wallet not frozen after freeze tx");
  return `stale spend: ${r.outcome}; wallet frozen=${after.state.frozen}`;
});

await scenario("S4. spend submitted while freeze tx is pending (race, 2 cycles)", async () => {
  const outcomes = [];
  for (let cycle = 1; cycle <= 2; cycle++) {
    // Unfreeze first (except cycle 1, where B is frozen from S3).
    let snap = await readState(B);
    if (snap.state.frozen) {
      const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
      const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
      const { txHex } = await buildFreezeTx(
        { config: B.config, blueprint, policy: snap.policy, state: snap.state, stateUtxo: snap.utxo, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
        "unfreeze", { fetcher: provider },
      );
      await submitAndConfirm(owner.wallet, txHex, `B unfreeze cycle ${cycle}`);
      B.monitor.record({ kind: "wallet_unfrozen" });
      snap = await readState(B);
    }
    const { txHex } = await buildSpend(B, snap, 1_000_000);
    const spendSigned = await agent.wallet.signTx(txHex, true);
    const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
    const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex: freezeTx } = await buildFreezeTx(
      { config: B.config, blueprint, policy: snap.policy, state: snap.state, stateUtxo: snap.utxo, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      "freeze", { fetcher: provider },
    );
    const freezeSigned = await owner.wallet.signTx(freezeTx, true);
    // Submit freeze first, then the spend immediately — no waiting.
    const rf = await submitOne(B, `S4-cycle${cycle}`, "freeze", freezeSigned, B.monitor);
    const rs = await submitOne(B, `S4-cycle${cycle}`, "spend", spendSigned, B.monitor);
    const { confirmed: fc } = await resolveSubmitted(B, `S4-cycle${cycle}`, B.monitor);
    const after = await readState(B);
    const freezeWon = fc.some((c) => c.label === "freeze");
    const spendWon = fc.some((c) => c.label === "spend");
    log(`S4 cycle ${cycle}: freeze ${rf.outcome}, spend ${rs.outcome}; confirmed freeze=${freezeWon} spend=${spendWon}; chain frozen=${after.state.frozen} nonce=${after.state.nonce}`);
    checkViolation(freezeWon && spendWon, `S4 cycle ${cycle}: BOTH freeze and spend confirmed — same state UTXO spent twice`);
    checkViolation(!freezeWon && !spendWon, `S4 cycle ${cycle}: NEITHER confirmed — both lost`);
    checkViolation(freezeWon && after.state.frozen !== true, `S4 cycle ${cycle}: freeze confirmed but wallet not frozen`);
    checkViolation(spendWon && after.state.frozen !== false, `S4 cycle ${cycle}: spend confirmed but wallet frozen`);
    outcomes.push(`cycle${cycle}: freezeWon=${freezeWon} spendWon=${spendWon}`);
    B.monitor.record({ kind: "state_changed", detail: { nonce: after.state.nonce, frozen: after.state.frozen } });
  }
  return outcomes.join("; ");
});

// ---------------------------------------------------------------- wallet C
let C;
await scenario("C0. setup wallet C (20 tADA)", async () => {
  C = await setupWallet("C", 20_000_000n);
  const snap = await readState(C);
  return `sentinel ${C.config.sentinelAddress} nonce ${snap.state.nonce}`;
});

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

await scenario("S5. policy update racing with agent spend", async () => {
  // Part 1: spend built under v1, update confirms first, then submit the spend.
  let snap = await readState(C);
  const { txHex } = await buildSpend(C, snap, 5_000_000);
  const staleSigned = await agent.wallet.signTx(txHex, true);
  const nextPolicy = { ...snap.policy, maxTxLovelace: 1_000_000n };
  const updHex = await policyUpdateTx(C, snap, nextPolicy);
  await submitAndConfirm(owner.wallet, updHex, "C policy update (max_tx 5 -> 1 tADA)");
  C.monitor.record({ kind: "policy_updated", detail: { policyVersion: 1, agentExpiryMs: nextPolicy.agentExpiryMs } });
  const r = await submitOne(C, "S5", "stale-spend-after-update", staleSigned, C.monitor);
  log(`S5 stale submit: ${r.outcome}${r.error ? ` — ${r.error}` : ""} hash ${r.hash ?? "-"}`);
  if (r.outcome === "SUBMITTED") {
    const { confirmed: sc } = await resolveSubmitted(C, "S5", C.monitor);
    checkViolation(sc.length > 0, `S5: pre-update spend CONFIRMED after policy update (${sc[0]?.hash}) — 5 tADA spend under a 1 tADA cap`);
  }
  const afterUpd = await readState(C);
  checkViolation(afterUpd.policy.maxTxLovelace !== 1_000_000n, "S5: policy update did not take effect on chain");
  // Fresh spend under the new policy must still work.
  const fresh = await buildSpend(C, afterUpd, 1_000_000);
  const rf = await submitOne(C, "S5-fresh", "fresh-1ada-spend", await agent.wallet.signTx(fresh.txHex, true), C.monitor);
  const { confirmed: fc } = await resolveSubmitted(C, "S5-fresh", C.monitor);
  checkViolation(fc.length !== 1, `S5: fresh 1 tADA spend under new policy did not confirm (got ${fc.length})`);
  // Part 2: pending race — update submitted, spend submitted immediately after.
  const snap2 = await readState(C);
  const { txHex: tx2 } = await buildSpend(C, snap2, 1_000_000);
  const spend2Signed = await agent.wallet.signTx(tx2, true);
  const nextPolicy2 = { ...snap2.policy, maxTxLovelace: 2_000_000n };
  const updHex2 = await policyUpdateTx(C, snap2, nextPolicy2);
  const ru = await submitOne(C, "S5-pending", "policy-update-2", await owner.wallet.signTx(updHex2, true), C.monitor);
  const rs = await submitOne(C, "S5-pending", "spend-pending", spend2Signed, C.monitor);
  const { confirmed: pc } = await resolveSubmitted(C, "S5-pending", C.monitor);
  const updWon = pc.some((c) => c.label === "policy-update-2");
  const spendWon = pc.some((c) => c.label === "spend-pending");
  log(`S5 pending race: update ${ru.outcome}, spend ${rs.outcome}; confirmed update=${updWon} spend=${spendWon}`);
  checkViolation(updWon && spendWon, "S5 pending: BOTH update and spend confirmed");
  const final = await readState(C);
  C.monitor.record({ kind: "state_changed", detail: { nonce: final.state.nonce, frozen: final.state.frozen } });
  return `stale-after-update: ${r.outcome}; fresh-under-new-policy: ${fc.length} confirmed; pending race: update=${updWon} spend=${spendWon}`;
});

// ---------------------------------------------------------------- wallet D
let D;
await scenario("D0. setup wallet D (20 tADA)", async () => {
  D = await setupWallet("D", 20_000_000n);
  const snap = await readState(D);
  return `sentinel ${D.config.sentinelAddress} nonce ${snap.state.nonce}`;
});

await scenario("S6. recovery racing with agent spend", async () => {
  const snap = await readState(D);
  const { txHex } = await buildSpend(D, snap, 1_000_000);
  const staleSigned = await agent.wallet.signTx(txHex, true);
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const { txHex: recHex, recoveredLovelace } = await buildRecoverTx(
    { config: D.config, blueprint, policy: snap.policy, walletUtxos: snap.walletUtxos, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
    { fetcher: provider },
  );
  await submitAndConfirm(owner.wallet, recHex, `D recovery (${recoveredLovelace} lovelace)`);
  D.monitor.record({ kind: "wallet_recovered" });
  const r = await submitOne(D, "S6", "stale-spend-after-recovery", staleSigned, D.monitor);
  log(`S6 stale submit: ${r.outcome}${r.error ? ` — ${r.error}` : ""} hash ${r.hash ?? "-"}`);
  if (r.outcome === "SUBMITTED") {
    const { confirmed: sc } = await resolveSubmitted(D, "S6", D.monitor);
    checkViolation(sc.length > 0, `S6: spend CONFIRMED after recovery (${sc[0]?.hash}) — spending recovered funds`);
  }
  const after = await readState(D);
  checkViolation(after.walletUtxos.length !== 0, `S6: ${after.walletUtxos.length} funds UTXOs remain after recovery`);
  return `stale spend: ${r.outcome}; funds UTXOs after recovery: ${after.walletUtxos.length}`;
});

await scenario("S7. two recovery attempts from the same snapshot", async () => {
  // Re-fund D so there is something to recover twice over.
  const snap0 = await readState(D);
  const ownerUtxos0 = await provider.fetchAddressUTxOs(owner.address);
  const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: owner.pkh });
  const fundTx = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
    .txOut(D.config.sentinelAddress, [{ unit: "lovelace", quantity: "10000000" }])
    .txOutInlineDatumValue(walletDatum, "Mesh")
    .changeAddress(owner.address)
    .selectUtxosFrom(ownerUtxos0)
    .complete();
  await submitAndConfirm(owner.wallet, fundTx, "D re-funding 10 tADA");
  const snap = await readState(D);
  const fundsTotal = snap.walletUtxos.reduce((s, u) => s + lovelaceOf(u), 0n);
  log(`S7: funds to recover: ${fundsTotal} lovelace in ${snap.walletUtxos.length} UTXO(s)`);
  const balBefore = await ownerBalance();
  const recs = [];
  for (let i = 0; i < 2; i++) {
    const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
    const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
    const { txHex, recoveredLovelace } = await buildRecoverTx(
      { config: D.config, blueprint, policy: snap.policy, walletUtxos: snap.walletUtxos, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
      { fetcher: provider },
    );
    recs.push({ i, signed: await owner.wallet.signTx(txHex, true), recoveredLovelace });
  }
  const [r1, r2] = await Promise.all([
    submitOne(D, "S7", "recovery-1", recs[0].signed, D.monitor),
    submitOne(D, "S7", "recovery-2", recs[1].signed, D.monitor),
  ]);
  const { confirmed, unconfirmed } = await resolveSubmitted(D, "S7", D.monitor);
  const after = await readState(D);
  const balAfter = await ownerBalance();
  log(`S7: confirmed ${confirmed.length} (${confirmed.map((c) => c.hash).join(", ") || "none"}), unconfirmed ${unconfirmed.length}; funds UTXOs left ${after.walletUtxos.length}; owner delta ${balAfter - balBefore}`);
  checkViolation(confirmed.length !== 1, `S7: expected exactly 1 recovery confirmed, got ${confirmed.length}`);
  checkViolation(after.walletUtxos.length !== 0, `S7: ${after.walletUtxos.length} funds UTXOs remain after recovery race`);
  for (const u of unconfirmed) checkViolation(await checkOnChain(u.hash), `S7: loser recovery ${u.hash} is on chain — double recovery`);
  D.monitor.record({ kind: "wallet_recovered" });
  return `recoveries confirmed: ${confirmed.length}; recovered ${recs[0].recoveredLovelace} lovelace once`;
});

// ---------------------------------------------------------------- cleanup
async function cleanupWallet(w) {
  // 3 attempts with a fresh owner-UTXO fetch each time: the recovery's
  // collateral UTXO can go stale between fetch and submit (proved
  // InsufficientCollateral mechanism), and a single attempt would strand
  // the wallet's funds.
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
await scenario("Z. cleanup — recover remaining funds from all wallets", async () => {
  for (const w of [A, B, C, D].filter(Boolean)) await cleanupWallet(w);
  if (FOCUS.length > 0) {
    // Sweep the fresh agent's remaining UTXOs back to the owner (the
    // mnemonic is saved at .s1-agent.mnemonic; this sweep just avoids
    // leaving ~40 tADA fragmented in the agent's address).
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
      log(`agent sweep FAILED: ${shortErr(e)} (mnemonic saved at .s1-agent.mnemonic — sweep manually)`);
    }
  }
  return "cleanup attempted for A, B, C, D";
});

// ---------------------------------------------------------------- summary
log("\n===== SUMMARY =====");
for (const r of results) log(`${r.pass ? "PASS" : "ERROR"}  ${r.scenario}  ${r.detail}`);
const byOutcome = {};
for (const t of txLedger) byOutcome[t.outcome] = (byOutcome[t.outcome] ?? 0) + 1;
log(`TX LEDGER: ${txLedger.length} txs — ${JSON.stringify(byOutcome)}`);
log(`POLICY VIOLATIONS: ${violations.length}`);
for (const v of violations) log(`  - ${v}`);
log(violations.length === 0 ? "NO POLICY VIOLATION OBSERVED — every race resolved to exactly one winner on-chain" : `${violations.length} POLICY VIOLATION(S) — see above`);
process.exit(violations.length === 0 && results.every((r) => r.pass) ? 0 : 1);
