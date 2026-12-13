#!/usr/bin/env node
/**
 * RED TEAM 04 — Network Chaos and Provider Reliability (mock / fault-injection).
 *
 * Tests the SDK retry layers, the CLI submission path, and the monitor
 * against a SIMULATED ledger (MockChain) wrapped in a fault-injecting
 * proxy. No real network is touched by this file; the live Preprod
 * verification lives in rt04-live.mjs.
 *
 * What the mock DOES model faithfully:
 *  - UTXO consumption (an input spent by a confirmed tx is gone),
 *  - validity-interval enforcement against a mock tip,
 *  - duplicate submission (mempool + confirmed),
 *  - confirmation delay (configurable per scenario),
 *  - the REAL SDK functions under test (submitTxWithRetry,
 *    retryingFetcher, previewAndSubmit, waitForConfirmation,
 *    findSentinelUtxos) and the REAL SentinelMonitor class.
 *
 * What the mock does NOT model (stated, not hidden):
 *  - Plutus script evaluation (builds use offline:true / completeSync),
 *  - fee-payer UTXO selection (the mock tracks only the sentinel-relevant
 *    inputs/outputs: funds + state UTXOs),
 *  - signatures (the fake signer returns the tx bytes unchanged),
 *  - real Koios error strings (emulated strings are realistic but the
 *    harness notes where a string is emulated).
 *
 * Run: node security/stress/rt04-mock.mjs
 * Log:  security/stress/rt04-log-2026-11-30.jsonl (JSON lines)
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { resolvePaymentKeyHash, resolveTxHash, serializeData } from "@meshsdk/core";
import {
  buildAgentSpendTx,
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
import {
  appendEvent,
  findSentinelUtxos,
  previewAndSubmit,
  waitForConfirmation,
} from "../../packages/cli/dist/tx.js";

const ROOT = new URL("../..", import.meta.url).pathname;
const LOG = `${ROOT}security/stress/rt04-log-2026-11-30.jsonl`;
const MONITOR_LOG = `${ROOT}security/stress/rt04-monitor-test.jsonl`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function record(scenario, expected, actual, evidence, verdict) {
  const row = { ts: new Date().toISOString(), scenario, expected, actual, evidence, verdict };
  results.push(row);
  appendFileSync(LOG, JSON.stringify(row) + "\n");
  console.log(`\n[${verdict}] ${scenario}\n  expected: ${expected}\n  actual:   ${actual}`);
  if (evidence && Object.keys(evidence).length) {
    console.log(`  evidence: ${JSON.stringify(evidence)}`);
  }
}
const shortErr = (e) => (typeof e === "string" ? e : (e?.message ?? String(e))).replace(/\s+/g, " ").slice(0, 240);

// ---------------------------------------------------------------------------
// Mock ledger
// ---------------------------------------------------------------------------
class MockChain {
  constructor() {
    this.utxos = new Map(); // "txHash#index" -> UTxO (confirmed set)
    this.mempool = new Map(); // hash -> meta
    this.confirmedTx = new Map(); // hash -> {hash, block}
    this.registered = new Map(); // hash -> meta (build-time registration)
    this.tipOffsetMs = 0; // mock tip = wall-clock + offset (advanceTip moves it)
    this.blockHeight = 100;
    this.confirmDelayMs = 2000;
    this.submitCount = 0;
  }
  nowMs() { return Date.now() + this.tipOffsetMs; }
  key(txHash, idx) { return `${txHash}#${idx}`; }
  addUtxo(u) { this.utxos.set(this.key(u.input.txHash, u.input.outputIndex), u); }
  register(meta) { this.registered.set(meta.hash, meta); }
  async fetchAddressUTxOs(address) {
    return [...this.utxos.values()].filter((u) => u.output.address === address);
  }
  async fetchTxInfo(hash) {
    const t = this.confirmedTx.get(hash);
    if (!t) throw new Error(`Transaction not found: ${hash}`);
    return t;
  }
  async fetchProtocolParameters() {
    return { minFeeA: 44, minFeeB: 155381, maxTxSize: 16384, maxValSize: 5000 };
  }
  async submitTx(txHex) {
    const hash = resolveTxHash(txHex);
    const meta = this.registered.get(hash);
    if (!meta) throw new Error(`MockChain: unknown tx ${hash} (not registered by harness)`);
    if (this.mempool.has(hash) || this.confirmedTx.has(hash)) {
      throw new Error("transaction already in the mempool");
    }
    for (const inp of meta.inputs) {
      if (!this.utxos.has(this.key(inp.txHash, inp.outputIndex))) {
        throw new Error("BadInputsUTxO");
      }
    }
    if (this.nowMs() < meta.invalidBeforeMs || this.nowMs() >= meta.invalidHereafterMs) {
      throw new Error("OutsideValidityIntervalUTxO");
    }
    // Only ACCEPTED submissions count (rejected attempts must not inflate it).
    this.submitCount++;
    this.mempool.set(hash, meta);
    setTimeout(() => this.confirm(hash), this.confirmDelayMs);
    return hash;
  }
  confirm(hash) {
    const meta = this.mempool.get(hash);
    if (!meta) return;
    this.mempool.delete(hash);
    for (const inp of meta.inputs) this.utxos.delete(this.key(inp.txHash, inp.outputIndex));
    for (const out of meta.outputs) this.utxos.set(this.key(out.input.txHash, out.input.outputIndex), out);
    this.blockHeight++;
    this.confirmedTx.set(hash, { hash, block: String(this.blockHeight), blockTime: Math.floor(this.nowMs() / 1000) });
  }
  mine() { for (const h of [...this.mempool.keys()]) this.confirm(h); }
  advanceTip(ms) { this.tipOffsetMs += ms; }
}

// ---------------------------------------------------------------------------
// Fault-injecting proxy (delegates to a target, injects per-method faults)
// ---------------------------------------------------------------------------
function makeFaulty(target) {
  const state = { rules: [], counts: {} };
  const api = {
    state,
    resetCounts() { state.counts = {}; },
    counts() { return { ...state.counts }; },
    /** fault applies to the next `times` invocations of `method`. */
    addRule(method, times, fault) { state.rules.push({ method, remaining: times, fault }); },
    clearRules() { state.rules = []; },
  };
  const nextFault = (method) => {
    const rule = state.rules.find((r) => r.method === method && r.remaining > 0);
    if (!rule) return null;
    rule.remaining--;
    return rule.fault;
  };
  const wrap = (method, args, through) => {
    state.counts[method] = (state.counts[method] ?? 0) + 1;
    const fault = nextFault(method);
    if (!fault) return through();
    switch (fault.type) {
      case "throw": throw new Error(fault.message);
      case "empty": return [];
      case "stale": return fault.list;
      case "delay": return sleep(fault.ms).then(through);
      case "dropAfterSuccess": return through().then((res) => {
        throw new Error(fault.message);
      });
      default: throw new Error(`unknown fault type ${fault.type}`);
    }
  };
  api.proxy = new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === "fetchAddressUTxOs") {
        return (address) => wrap("fetchAddressUTxOs", [address], () => t.fetchAddressUTxOs(address));
      }
      if (prop === "fetchTxInfo") {
        return (hash) => wrap("fetchTxInfo", [hash], () => t.fetchTxInfo(hash));
      }
      if (prop === "submitTx") {
        return (txHex) => wrap("submitTx", [txHex], () => t.submitTx(txHex));
      }
      const value = Reflect.get(t, prop, receiver);
      return typeof value === "function" ? value.bind(t) : value;
    },
  });
  return api;
}

// ---------------------------------------------------------------------------
// Mock wallet fixture
// ---------------------------------------------------------------------------
// Addresses are the REAL throwaway demo addresses (strings only — no keys
// are read, no signing happens in the mock) so MeshTxBuilder accepts them
// as valid bech32. The sentinel address is the REAL applied address for
// the mock policy id, computed from the blueprint — the builder rejects
// a mismatched script address, so a fake string cannot be used here.
const OWNER_ADDR = "addr_test1qzlljnruv93lchx9saq8fy7hhs6k0v90mt70dezfvujsj3e5wnruztfmfjnuc04uldgsxaxlhsen0fmunr39f663s0dqy2ysz9";
const AGENT_ADDR = "addr_test1qpgqh7yyyk4xqasplmg863sw4pgwca5pjs4tr8sjxp82dtsq04mtka3r34wcjtga9v4a7tn5nm555cycg6ff9eqxrljqhjlke7";
const OWNER_PKH = resolvePaymentKeyHash(OWNER_ADDR);
const AGENT_PKH = resolvePaymentKeyHash(AGENT_ADDR);
const POLICY_ID = "ab".repeat(28);
const ASSET_HEX = "53454e54494e454c"; // "SENTINEL"
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const SENTINEL_ADDR = sentinelScript(blueprint, POLICY_ID, ASSET_HEX).address;

function policyDatum() {
  return {
    ownerPkh: OWNER_PKH, agentPkh: AGENT_PKH,
    maxTxLovelace: 5_000_000n, maxWindowSpending: 20_000_000n,
    allowedDestinations: [OWNER_PKH], allowedAssetPolicies: [],
    agentExpiryMs: Date.now() + 7 * 24 * 3600_000,
    cooldownMs: 0, windowMs: 86_400_000, policyVersion: 1,
  };
}
function stateDatum(nonce = 0, windowSpend = 0n, lastSpendMs = 0) {
  return { ownerPkh: OWNER_PKH, lastSpendMs, windowStartMs: Date.now(), windowSpend, nonce, frozen: false };
}
function utxo(txHash, idx, address, lovelace, datumKind, datum) {
  const amount = [{ unit: "lovelace", quantity: String(lovelace) }];
  if (datumKind === "policy") amount.push({ unit: `${POLICY_ID}${ASSET_HEX}`, quantity: "1" });
  return {
    input: { txHash, outputIndex: idx },
    output: {
      address,
      amount,
      ...(datumKind === "policy"
        ? { plutusData: serializeData(encodePolicyDatum(datum)) }
        : { plutusData: serializeData(encodeSentinelDatum({ kind: datumKind, ...(datumKind === "WalletFunds" ? { ownerPkh: datum.ownerPkh } : { state: datum }) })) }),
    },
  };
}

/** Fresh mock wallet: policy + 20 tADA funds + state (nonce 0) + agent UTXOs. */
function freshWallet(chain) {
  const pol = policyDatum();
  chain.addUtxo(utxo("00".repeat(32), 0, OWNER_ADDR, 2_000_000, "policy", pol));
  chain.addUtxo(utxo("11".repeat(32), 0, SENTINEL_ADDR, 20_000_000, "WalletFunds", { ownerPkh: OWNER_PKH }));
  chain.addUtxo(utxo("22".repeat(32), 0, SENTINEL_ADDR, 2_000_000, "SpendState", stateDatum()));
  chain.addUtxo(utxo("33".repeat(32), 0, AGENT_ADDR, 5_000_000, "WalletFunds", { ownerPkh: OWNER_PKH }));
  chain.addUtxo(utxo("44".repeat(32), 0, AGENT_ADDR, 10_000_000, "WalletFunds", { ownerPkh: OWNER_PKH }));
  const config = {
    network: "Preprod", sentinelAddress: SENTINEL_ADDR, policyAddress: OWNER_ADDR,
    policyNft: { policyId: POLICY_ID, assetNameHex: ASSET_HEX },
  };
  return { config, policy: pol };
}

async function readSnap(chain, config) {
  const utxos = await chain.fetchAddressUTxOs(config.sentinelAddress);
  let stateUtxo = null; let state = null; const walletUtxos = [];
  for (const u of utxos) {
    if (!u.output.plutusData) continue;
    const d = decodeSentinelDatum(u.output.plutusData);
    if (d.kind === "SpendState") { stateUtxo = u; state = d.state; }
    else walletUtxos.push(u);
  }
  if (!stateUtxo) throw new Error("mock: state UTXO not found");
  const policyUtxos = await chain.fetchAddressUTxOs(config.policyAddress);
  const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
  const pUtxo = policyUtxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit));
  return { utxo: stateUtxo, state, walletUtxos, policyUtxo: pUtxo, policy: decodePolicyDatum(pUtxo.output.plutusData) };
}

/** Build an offline agent spend from a snapshot; register it with the mock chain. */
async function buildSpend(chain, config, snap, amount, validityLowerMs, validityUpperMs) {
  const agentUtxos = await chain.fetchAddressUTxOs(AGENT_ADDR);
  const collateral = agentUtxos.filter((u) => u.output.amount.length === 1)
    .sort((a, b) => Number(BigInt(b.output.amount[0].quantity) - BigInt(a.output.amount[0].quantity)))[0];
  const { txHex, nextState } = await buildAgentSpendTx(
    {
      config, blueprint, policy: snap.policy, state: snap.state,
      refs: { walletUtxo: snap.walletUtxos[0], stateUtxo: snap.utxo, policyUtxo: snap.policyUtxo, collateralUtxo: collateral, payerUtxos: agentUtxos },
      payments: [{ address: OWNER_ADDR, recipientPkh: OWNER_PKH, lovelace: BigInt(amount) }],
      agentAddress: AGENT_ADDR,
      validityLowerMs, validityUpperMs,
    },
    { offline: true },
  );
  const hash = resolveTxHash(txHex);
  const fundsIn = BigInt(snap.walletUtxos[0].output.amount.find((a) => a.unit === "lovelace").quantity);
  chain.register({
    hash,
    inputs: [snap.walletUtxos[0].input, snap.utxo.input],
    outputs: [
      utxo(hash, 0, OWNER_ADDR, amount, "WalletFunds", { ownerPkh: OWNER_PKH }),
      utxo(hash, 1, SENTINEL_ADDR, fundsIn - BigInt(amount), "WalletFunds", { ownerPkh: OWNER_PKH }),
      utxo(hash, 2, SENTINEL_ADDR, 2_000_000, "SpendState", nextState),
    ],
    invalidBeforeMs: validityLowerMs, invalidHereafterMs: validityUpperMs,
  });
  return { txHex, hash, nextState };
}

const FAKE_SIGNER = { wallet: { signTx: async (hex) => hex }, address: AGENT_ADDR, pkh: AGENT_PKH };

writeFileSync(LOG, "");
writeFileSync(MONITOR_LOG, "");
console.log("RED TEAM 04 mock harness — start");

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

// S1 — Koios read timeout
async function s1() {
  // (a) persistent timeout on every attempt
  {
    const chain = new MockChain();
    const faulty = makeFaulty(chain);
    faulty.addRule("fetchAddressUTxOs", 99, { type: "throw", message: "fetch failed" });
    const fetcher = retryingFetcher(faulty.proxy, { attempts: 3, delayMs: 100 });
    const t0 = Date.now();
    let err = null;
    try { await fetcher.fetchAddressUTxOs(SENTINEL_ADDR); } catch (e) { err = e; }
    const elapsed = Date.now() - t0;
    record("S1a read timeout (persistent)", "error surfaces after 3 attempts; never returned as []",
      err ? `threw after ${faulty.counts().fetchAddressUTxOs} attempts in ${elapsed}ms: ${shortErr(err)}` : "NO ERROR — returned data",
      { attempts: faulty.counts().fetchAddressUTxOs, elapsedMs: elapsed },
      err && faulty.counts().fetchAddressUTxOs === 3 ? "PASS" : "FAIL");
  }
  // (b) transient timeout: fail twice, then succeed
  {
    const chain = new MockChain(); freshWallet(chain);
    const faulty = makeFaulty(chain);
    faulty.addRule("fetchAddressUTxOs", 2, { type: "throw", message: "ETIMEDOUT" });
    const fetcher = retryingFetcher(faulty.proxy, { attempts: 3, delayMs: 100 });
    const t0 = Date.now();
    const utxos = await fetcher.fetchAddressUTxOs(SENTINEL_ADDR);
    record("S1b read timeout (transient, 2 failures then ok)", "recovers on attempt 3, returns real UTXOs",
      `returned ${utxos.length} UTXOs after ${faulty.counts().fetchAddressUTxOs} attempts in ${Date.now() - t0}ms`,
      { attempts: faulty.counts().fetchAddressUTxOs, utxoCount: utxos.length },
      utxos.length === 2 && faulty.counts().fetchAddressUTxOs === 3 ? "PASS" : "FAIL");
  }
  // (c) genuinely empty address: every read costs the full retry budget
  {
    const chain = new MockChain(); // no wallet seeded
    const fetcher = retryingFetcher(chain, { attempts: 3, delayMs: 100 });
    const t0 = Date.now();
    const utxos = await fetcher.fetchAddressUTxOs(SENTINEL_ADDR);
    record("S1c genuinely empty address", "returns [] (indistinguishable from a broken provider returning [])",
      `returned [] after ${Date.now() - t0}ms (3 attempts, 2 x 100ms delays)`,
      { elapsedMs: Date.now() - t0, utxoCount: utxos.length },
      utxos.length === 0 ? "PASS" : "FAIL");
  }
}

// S2 — Koios returns an empty UTXO list unexpectedly
async function s2() {
  // (a) empty twice, then real data
  {
    const chain = new MockChain(); freshWallet(chain);
    const faulty = makeFaulty(chain);
    faulty.addRule("fetchAddressUTxOs", 2, { type: "empty" });
    const fetcher = retryingFetcher(faulty.proxy, { attempts: 3, delayMs: 100 });
    const utxos = await fetcher.fetchAddressUTxOs(SENTINEL_ADDR);
    record("S2a empty list (transient, 2 empties then data)", "retries on empty, returns real UTXOs",
      `returned ${utxos.length} UTXOs after ${faulty.counts().fetchAddressUTxOs} attempts`,
      { attempts: faulty.counts().fetchAddressUTxOs, utxoCount: utxos.length },
      utxos.length === 2 ? "PASS" : "FAIL");
  }
  // (b) persistent empty on a FUNDED address — what does the caller conclude?
  {
    const chain = new MockChain(); const { config } = freshWallet(chain);
    const faulty = makeFaulty(chain);
    faulty.addRule("fetchAddressUTxOs", 99, { type: "empty" });
    const fetcher = retryingFetcher(faulty.proxy, { attempts: 3, delayMs: 100 });
    const utxos = await fetcher.fetchAddressUTxOs(SENTINEL_ADDR);
    let callerErr = null;
    try { await findSentinelUtxos(fetcher, config); } catch (e) { callerErr = e; }
    record("S2b empty list (persistent) on funded wallet", "read layer returns []; caller must not mistake this for 'wallet not initialised'",
      `read returned [] (3 attempts); findSentinelUtxos threw: ${shortErr(callerErr)}`,
      { readResult: "[]", callerError: shortErr(callerErr) },
      callerErr && /not found/.test(callerErr.message) ? "FINDING" : "FAIL");
  }
}

// S3 — Koios returns stale UTXO data
async function s3() {
  const chain = new MockChain(); const { config } = freshWallet(chain);
  // Advance the wallet on-chain: a spend confirms, producing a NEW state UTXO.
  const snap0 = await readSnap(chain, config);
  const now = Date.now();
  const { txHex } = await buildSpend(chain, config, snap0, 1_000_000, now, now + 600_000);
  chain.confirmDelayMs = 10;
  await chain.submitTx(txHex);
  await sleep(50);
  // Now the provider returns the STALE pre-spend snapshot on every read.
  const staleList = [
    utxo("11".repeat(32), 0, SENTINEL_ADDR, 20_000_000, "WalletFunds", { ownerPkh: OWNER_PKH }),
    utxo("22".repeat(32), 0, SENTINEL_ADDR, 2_000_000, "SpendState", stateDatum(0)),
  ];
  const faulty = makeFaulty(chain);
  faulty.addRule("fetchAddressUTxOs", 99, { type: "stale", list: staleList });
  const fetcher = retryingFetcher(faulty.proxy, { attempts: 3, delayMs: 100 });
  const t0 = Date.now();
  const utxos = await fetcher.fetchAddressUTxOs(SENTINEL_ADDR);
  const attempts = faulty.counts().fetchAddressUTxOs;
  // Build from the stale snapshot and submit: the ledger is the only backstop.
  const staleStateUtxo = utxos.find((u) => u.input.txHash === "22".repeat(32));
  const staleFunds = utxos.find((u) => u.input.txHash === "11".repeat(32));
  let submitErr = null;
  try {
    const snapStale = { ...snap0, utxo: staleStateUtxo, state: stateDatum(0), walletUtxos: [staleFunds] };
    const b = await buildSpend(chain, config, snapStale, 1_000_000, Date.now(), Date.now() + 600_000);
    await chain.submitTx(b.txHex);
  } catch (e) { submitErr = e; }
  const after = await readSnap(chain, config);
  record("S3 stale UTXO data", "read layer detects staleness OR the stale build fails safely at submit; no silent wrong-state spend",
    `stale non-empty list returned after ${attempts} attempt(s) in ${Date.now() - t0}ms (no retry, no signal); stale spend submit: ${shortErr(submitErr)}; chain nonce still ${after.state.nonce}`,
    { readAttempts: attempts, submitError: shortErr(submitErr), chainNonce: after.state.nonce },
    attempts === 1 && submitErr && /BadInputsUTxO/.test(submitErr.message) && after.state.nonce === 1 ? "FINDING" : "FAIL");
}

// S4 — node connection drops during submission
async function s4() {
  const chain = new MockChain(); const { config } = freshWallet(chain);
  const snap = await readSnap(chain, config);
  const now = Date.now();
  const { txHex, hash } = await buildSpend(chain, config, snap, 1_000_000, now, now + 600_000);
  const faulty = makeFaulty(chain);
  faulty.addRule("submitTx", 1, { type: "throw", message: "TxCmdTxSubmitConnectionError: Network.Socket.connect (Name or service not known) does not exist" });
  const t0 = Date.now();
  const returned = await submitTxWithRetry(faulty.proxy, txHex, { maxWaitMs: 30_000, intervalMs: 100 });
  chain.mine(); // confirm immediately instead of waiting out confirmDelayMs
  const onChain = await chain.fetchTxInfo(hash).then(() => true).catch(() => false);
  record("S4 connection drop during submission", "retry with identical bytes succeeds; exactly one tx on chain",
    `submitTx invoked ${faulty.counts().submitTx}x in ${Date.now() - t0}ms; returned ${returned === hash ? "same hash" : "DIFFERENT hash"}; on-chain: ${onChain}; chain submitCount=${chain.submitCount}`,
    { submitInvocations: faulty.counts().submitTx, chainSubmits: chain.submitCount, onChain },
    returned === hash && chain.submitCount === 1 && onChain ? "PASS" : "FAIL");
}

// S5 — submission succeeds but the response is lost
async function s5() {
  const chain = new MockChain(); const { config } = freshWallet(chain);
  chain.confirmDelayMs = 2000;
  const snap = await readSnap(chain, config);
  const now = Date.now();
  const { txHex, hash } = await buildSpend(chain, config, snap, 1_000_000, now, now + 600_000);
  const faulty = makeFaulty(chain);
  faulty.addRule("submitTx", 1, { type: "dropAfterSuccess", message: "TxCmdTxSubmitConnectionError: Network.Socket.connect does not exist" });
  // (a) raw SDK layer
  let sdkErr = null;
  try { await submitTxWithRetry(faulty.proxy, txHex, { maxWaitMs: 30_000, intervalMs: 100 }); } catch (e) { sdkErr = e; }
  await sleep(2600);
  const landed = await chain.fetchTxInfo(hash).then(() => true).catch(() => false);
  record("S5a response lost — SDK layer (submitTxWithRetry)", "caller can distinguish 'landed' from 'rejected' (or the function must not throw a false rejection)",
    `submitTxWithRetry threw: ${shortErr(sdkErr)} (submit invocations: ${faulty.counts().submitTx}); tx on chain: ${landed}`,
    { submitInvocations: faulty.counts().submitTx, threw: shortErr(sdkErr), onChain: landed },
    sdkErr && landed ? "FINDING" : "FAIL");
  // (b) CLI layer: previewAndSubmit's 60s fallback should rescue the same fault
  const chain2 = new MockChain(); const w2 = freshWallet(chain2);
  chain2.confirmDelayMs = 2000;
  const snap2 = await readSnap(chain2, w2.config);
  const { txHex: hex2, hash: hash2 } = await buildSpend(chain2, w2.config, snap2, 1_000_000, Date.now(), Date.now() + 600_000);
  const faulty2 = makeFaulty(chain2);
  faulty2.addRule("submitTx", 1, { type: "dropAfterSuccess", message: "TxCmdTxSubmitConnectionError: Network.Socket.connect does not exist" });
  const t0 = Date.now();
  let cliResult = null; let cliErr = null;
  try {
    cliResult = await previewAndSubmit(FAKE_SIGNER, retryingFetcher(faulty2.proxy), hex2,
      ["agent spend 1,000,000 lovelace"], true,
      { logPath: MONITOR_LOG, submittedKind: "spend_submitted", confirmedKind: "spend_confirmed", rejectedChainKind: "spend_rejected_chain", lovelace: "1000000" });
  } catch (e) { cliErr = e; }
  const landed2 = await chain2.fetchTxInfo(hash2).then(() => true).catch(() => false);
  const { readFileSync } = await import("node:fs");
  const monLog = readFileSync(MONITOR_LOG, "utf8");
  record("S5b response lost — CLI layer (previewAndSubmit)", "60s confirmation fallback rescues the tx; monitor records submitted+confirmed, NOT rejected",
    cliErr ? `CLI threw: ${shortErr(cliErr)}` : `CLI returned confirmed=${cliResult?.confirmed} in ${Date.now() - t0}ms; on-chain: ${landed2}; monitor has rejected_chain: ${monLog.includes("spend_rejected_chain")}, confirmed: ${monLog.includes("spend_confirmed")}`,
    { confirmed: cliResult?.confirmed ?? null, threw: cliErr ? shortErr(cliErr) : null, onChain: landed2, monitorRejected: monLog.includes("spend_rejected_chain"), monitorConfirmed: monLog.includes("spend_confirmed") },
    !cliErr && cliResult?.confirmed && landed2 && !monLog.includes("spend_rejected_chain") ? "PASS" : "FAIL");
}

// S6 — transaction confirmation is delayed
async function s6() {
  // (a) confirm at 30s: inside the 180s budget
  {
    const chain = new MockChain(); const { config } = freshWallet(chain);
    chain.confirmDelayMs = 30_000;
    const snap = await readSnap(chain, config);
    const { txHex, hash } = await buildSpend(chain, config, snap, 1_000_000, Date.now(), Date.now() + 600_000);
    await chain.submitTx(txHex);
    const t0 = Date.now();
    const confirmed = await waitForConfirmation(chain, hash, 180_000);
    record("S6a confirmation delayed 30s", "waitForConfirmation(180s) still sees it",
      `confirmed=${confirmed} after ${Date.now() - t0}ms`,
      { confirmed, elapsedMs: Date.now() - t0 },
      confirmed ? "PASS" : "FAIL");
  }
  // (b) confirm after the budget (scaled: 15s delay vs 10s budget)
  {
    const chain = new MockChain(); const { config } = freshWallet(chain);
    chain.confirmDelayMs = 15_000;
    const snap = await readSnap(chain, config);
    const { txHex, hash } = await buildSpend(chain, config, snap, 1_000_000, Date.now(), Date.now() + 600_000);
    await chain.submitTx(txHex);
    const t0 = Date.now();
    const confirmed = await waitForConfirmation(chain, hash, 10_000);
    await sleep(6000); // let it land after the budget expired
    const landed = await chain.fetchTxInfo(hash).then(() => true).catch(() => false);
    record("S6b confirmation delayed past budget (15s delay, 10s budget)", "returns false; no monitor event distinguishes 'unknown' from 'rejected'",
      `waitForConfirmation=${confirmed} after ${Date.now() - t0}ms; tx on chain afterwards: ${landed}`,
      { confirmed, onChainAfter: landed },
      confirmed === false && landed ? "FINDING" : "FAIL");
  }
  // (c) submit error + confirmation AFTER the 60s fallback window (scaled: 75s delay, real 60s fallback)
  {
    const chain = new MockChain(); const { config } = freshWallet(chain);
    chain.confirmDelayMs = 75_000;
    const snap = await readSnap(chain, config);
    const { txHex, hash } = await buildSpend(chain, config, snap, 1_000_000, Date.now(), Date.now() + 600_000);
    const faulty = makeFaulty(chain);
    faulty.addRule("submitTx", 1, { type: "dropAfterSuccess", message: "TxCmdTxSubmitConnectionError: Network.Socket.connect does not exist" });
    writeFileSync(MONITOR_LOG, "");
    const t0 = Date.now();
    let cliErr = null;
    try {
      await previewAndSubmit(FAKE_SIGNER, retryingFetcher(faulty.proxy), txHex,
        ["agent spend 1,000,000 lovelace"], true,
        { logPath: MONITOR_LOG, submittedKind: "spend_submitted", confirmedKind: "spend_confirmed", rejectedChainKind: "spend_rejected_chain", lovelace: "1000000" });
    } catch (e) { cliErr = e; }
    const elapsed = Date.now() - t0;
    await sleep(80_000 - elapsed); // let the tx land after the CLI gave up
    const landed = await chain.fetchTxInfo(hash).then(() => true).catch(() => false);
    const { readFileSync } = await import("node:fs");
    const monLog = readFileSync(MONITOR_LOG, "utf8");
    record("S6c submit error + confirmation AFTER 60s fallback (75s delay)", "CLI must not record a false rejection for a tx that later lands",
      `CLI threw after ${elapsed}ms: ${shortErr(cliErr)}; monitor has rejected_chain: ${monLog.includes("spend_rejected_chain")}; tx on chain afterwards: ${landed}`,
      { threw: shortErr(cliErr), monitorRejected: monLog.includes("spend_rejected_chain"), onChainAfter: landed },
      cliErr && monLog.includes("spend_rejected_chain") && landed ? "FINDING" : "FAIL");
  }
}

// S7 — transaction rejected due to validity interval
async function s7() {
  const chain = new MockChain(); const { config } = freshWallet(chain);
  const snap = await readSnap(chain, config);
  const now = Date.now();
  // Interval opens 60s in the future; mock tip is "now".
  const { txHex, hash } = await buildSpend(chain, config, snap, 1_000_000, now + 60_000, now + 660_000);
  const faulty = makeFaulty(chain);
  const t0 = Date.now();
  let err = null;
  try { await submitTxWithRetry(faulty.proxy, txHex, { maxWaitMs: 12_000, intervalMs: 2000 }); } catch (e) { err = e; }
  const elapsed = Date.now() - t0;
  const invocations = faulty.counts().submitTx ?? 0;
  // Advance the tip past the interval start and resubmit the IDENTICAL bytes.
  chain.advanceTip(61_000);
  faulty.clearRules();
  const returned = await submitTxWithRetry(faulty.proxy, txHex, { maxWaitMs: 30_000, intervalMs: 100 });
  chain.mine(); // confirm immediately instead of waiting out confirmDelayMs
  const landed = await chain.fetchTxInfo(hash).then(() => true).catch(() => false);
  record("S7 validity-interval rejection", "retries OutsideValidityInterval until budget, then the identical bytes land once the interval opens; no duplicate",
    `first attempt: threw after ${invocations} submit invocations in ${elapsed}ms (${shortErr(err)}); after tip advance: returned ${returned === hash}; on-chain: ${landed}; chain submitCount=${chain.submitCount}`,
    { firstAttemptInvocations: invocations, firstElapsedMs: elapsed, resubmittedHash: returned === hash, onChain: landed, chainSubmits: chain.submitCount },
    invocations >= 5 && landed && chain.submitCount === 1 ? "PASS" : "FAIL");
}

// S8 — provider returns HTTP 429
async function s8() {
  // (a) submit path
  {
    const chain = new MockChain(); const { config } = freshWallet(chain);
    const snap = await readSnap(chain, config);
    const { txHex } = await buildSpend(chain, config, snap, 1_000_000, Date.now(), Date.now() + 600_000);
    const faulty = makeFaulty(chain);
    faulty.addRule("submitTx", 99, { type: "throw", message: "HTTP 429 Too Many Requests" });
    let err = null;
    try { await submitTxWithRetry(faulty.proxy, txHex, { maxWaitMs: 30_000, intervalMs: 100 }); } catch (e) { err = e; }
    record("S8a HTTP 429 on submit", "429 is transient rate-limiting; the retry list should include it (check: 502/503/504 are listed, 429 is not)",
      `threw after ${faulty.counts().submitTx} submit invocation(s): ${shortErr(err)}; chain submitCount=${chain.submitCount}`,
      { submitInvocations: faulty.counts().submitTx, chainSubmits: chain.submitCount },
      faulty.counts().submitTx === 1 && chain.submitCount === 0 ? "FINDING" : "FAIL");
  }
  // (b) read path (asymmetry check)
  {
    const chain = new MockChain(); freshWallet(chain);
    const faulty = makeFaulty(chain);
    faulty.addRule("fetchAddressUTxOs", 2, { type: "throw", message: "HTTP 429 Too Many Requests" });
    const fetcher = retryingFetcher(faulty.proxy, { attempts: 3, delayMs: 100 });
    const utxos = await fetcher.fetchAddressUTxOs(SENTINEL_ADDR);
    record("S8b HTTP 429 on read", "read layer retries on ANY throw, so 429s recover there (asymmetry vs submit path)",
      `returned ${utxos.length} UTXOs after ${faulty.counts().fetchAddressUTxOs} attempts`,
      { attempts: faulty.counts().fetchAddressUTxOs, utxoCount: utxos.length },
      utxos.length === 2 ? "PASS" : "FAIL");
  }
}

// S9 — provider returns HTTP 500
async function s9() {
  const chain = new MockChain(); const { config } = freshWallet(chain);
  const snap = await readSnap(chain, config);
  const { txHex } = await buildSpend(chain, config, snap, 1_000_000, Date.now(), Date.now() + 600_000);
  const faulty = makeFaulty(chain);
  faulty.addRule("submitTx", 99, { type: "throw", message: "HTTP 500 Internal Server Error" });
  let err = null;
  try { await submitTxWithRetry(faulty.proxy, txHex, { maxWaitMs: 30_000, intervalMs: 100 }); } catch (e) { err = e; }
  record("S9 HTTP 500 on submit", "500 is a transient server error; the retry list matches 502/503/504 but NOT 500",
    `threw after ${faulty.counts().submitTx} submit invocation(s): ${shortErr(err)}; chain submitCount=${chain.submitCount}`,
    { submitInvocations: faulty.counts().submitTx, chainSubmits: chain.submitCount },
    faulty.counts().submitTx === 1 && chain.submitCount === 0 ? "FINDING" : "FAIL");
}

// S10 — intermittent DNS / connection failure
async function s10() {
  // (a) reads
  {
    const chain = new MockChain(); freshWallet(chain);
    const faulty = makeFaulty(chain);
    faulty.addRule("fetchAddressUTxOs", 2, { type: "throw", message: "getaddrinfo ENOTFOUND api.koios.rest" });
    const fetcher = retryingFetcher(faulty.proxy, { attempts: 3, delayMs: 100 });
    const utxos = await fetcher.fetchAddressUTxOs(SENTINEL_ADDR);
    record("S10a DNS failure on read (ENOTFOUND x2 then ok)", "read layer recovers",
      `returned ${utxos.length} UTXOs after ${faulty.counts().fetchAddressUTxOs} attempts`,
      { attempts: faulty.counts().fetchAddressUTxOs, utxoCount: utxos.length },
      utxos.length === 2 ? "PASS" : "FAIL");
  }
  // (b) submit
  {
    const chain = new MockChain(); const { config } = freshWallet(chain);
    const snap = await readSnap(chain, config);
    const { txHex, hash } = await buildSpend(chain, config, snap, 1_000_000, Date.now(), Date.now() + 600_000);
    const faulty = makeFaulty(chain);
    faulty.addRule("submitTx", 1, { type: "throw", message: "getaddrinfo EAI_AGAIN api.koios.rest" });
    const returned = await submitTxWithRetry(faulty.proxy, txHex, { maxWaitMs: 30_000, intervalMs: 100 });
    record("S10b DNS failure on submit (EAI_AGAIN once then ok)", "submit layer retries ENOTFOUND/EAI_AGAIN; exactly one tx lands",
      `submit invocations: ${faulty.counts().submitTx}; returned ${returned === hash}; chain submitCount=${chain.submitCount}`,
      { submitInvocations: faulty.counts().submitTx, chainSubmits: chain.submitCount },
      returned === hash && chain.submitCount === 1 ? "PASS" : "FAIL");
  }
}

// S11 — duplicate submission attempts
async function s11() {
  const chain = new MockChain(); const { config } = freshWallet(chain);
  chain.confirmDelayMs = 2000;
  const snap = await readSnap(chain, config);
  const { txHex, hash } = await buildSpend(chain, config, snap, 1_000_000, Date.now(), Date.now() + 600_000);
  const first = await submitTxWithRetry(chain, txHex, { maxWaitMs: 30_000, intervalMs: 100 });
  let dupErr = null;
  const t0 = Date.now();
  try { await submitTxWithRetry(chain, txHex, { maxWaitMs: 30_000, intervalMs: 100 }); } catch (e) { dupErr = e; }
  const dupElapsed = Date.now() - t0;
  await sleep(2600);
  const landed = await chain.fetchTxInfo(hash).then(() => true).catch(() => false);
  record("S11a duplicate submission (SDK layer)", "second submit fails immediately (no retry); exactly one tx on chain",
    `first=${first === hash}; duplicate threw after ${dupElapsed}ms: ${shortErr(dupErr)}; chain submitCount=${chain.submitCount}; on-chain: ${landed}`,
    { duplicateElapsedMs: dupElapsed, chainSubmits: chain.submitCount, onChain: landed },
    dupElapsed < 1000 && chain.submitCount === 1 && landed ? "PASS" : "FAIL");
  // (b) via the CLI: the duplicate error is rescued by the 60s confirmation check
  writeFileSync(MONITOR_LOG, "");
  let cliResult = null; let cliErr = null;
  try {
    cliResult = await previewAndSubmit(FAKE_SIGNER, retryingFetcher(chain), txHex,
      ["agent spend 1,000,000 lovelace (duplicate resubmit)"], true,
      { logPath: MONITOR_LOG, submittedKind: "spend_submitted", confirmedKind: "spend_confirmed", rejectedChainKind: "spend_rejected_chain", lovelace: "1000000" });
  } catch (e) { cliErr = e; }
  const { readFileSync } = await import("node:fs");
  const monLog = readFileSync(MONITOR_LOG, "utf8");
  record("S11b duplicate submission (CLI layer)", "duplicate error + confirmed on chain => CLI reports success, no false rejection",
    cliErr ? `CLI threw: ${shortErr(cliErr)}` : `CLI returned confirmed=${cliResult?.confirmed}; monitor rejected: ${monLog.includes("spend_rejected_chain")}`,
    { confirmed: cliResult?.confirmed ?? null, threw: cliErr ? shortErr(cliErr) : null, monitorRejected: monLog.includes("spend_rejected_chain") },
    !cliErr && cliResult?.confirmed && !monLog.includes("spend_rejected_chain") ? "PASS" : "FAIL");
}

// S12 — retry budget expires
async function s12() {
  // (a) submit side
  {
    const chain = new MockChain(); const { config } = freshWallet(chain);
    const snap = await readSnap(chain, config);
    const { txHex } = await buildSpend(chain, config, snap, 1_000_000, Date.now(), Date.now() + 600_000);
    const faulty = makeFaulty(chain);
    faulty.addRule("submitTx", 99, { type: "throw", message: "TxCmdTxSubmitConnectionError: Network.Socket.connect does not exist" });
    const t0 = Date.now();
    let err = null;
    try { await submitTxWithRetry(faulty.proxy, txHex, { maxWaitMs: 10_000, intervalMs: 2000 }); } catch (e) { err = e; }
    const elapsed = Date.now() - t0;
    record("S12a retry budget expires (submit, 10s budget)", "throws after ~budget; tx never reached the chain; error is the last connection error",
      `threw after ${elapsed}ms, ${faulty.counts().submitTx} invocations: ${shortErr(err)}; chain submitCount=${chain.submitCount}`,
      { elapsedMs: elapsed, invocations: faulty.counts().submitTx, chainSubmits: chain.submitCount },
      elapsed >= 9000 && elapsed < 15000 && chain.submitCount === 0 ? "PASS" : "FAIL");
  }
  // (b) read side
  {
    const chain = new MockChain(); freshWallet(chain);
    const faulty = makeFaulty(chain);
    faulty.addRule("fetchAddressUTxOs", 99, { type: "throw", message: "fetch failed" });
    const fetcher = retryingFetcher(faulty.proxy, { attempts: 3, delayMs: 100 });
    const t0 = Date.now();
    let err = null;
    try { await fetcher.fetchAddressUTxOs(SENTINEL_ADDR); } catch (e) { err = e; }
    record("S12b retry budget expires (read, 3 attempts)", "throws the last error after 3 attempts; does not return []",
      `threw after ${Date.now() - t0}ms, ${faulty.counts().fetchAddressUTxOs} attempts: ${shortErr(err)}`,
      { attempts: faulty.counts().fetchAddressUTxOs, elapsedMs: Date.now() - t0 },
      err && faulty.counts().fetchAddressUTxOs === 3 ? "PASS" : "FAIL");
  }
}

// S15 — monitor receives duplicate or out-of-order events
async function s15() {
  const mon = new SentinelMonitor();
  const txA = "aa".repeat(32);
  const txB = "bb".repeat(32);
  // (a) duplicate spend_confirmed, same txHash
  mon.record({ kind: "spend_submitted", txHash: txA, lovelace: "1000000", observedAt: "2026-11-30T09:00:00.000Z" });
  mon.record({ kind: "spend_confirmed", txHash: txA, lovelace: "1000000", observedAt: "2026-11-30T09:01:00.000Z" });
  mon.record({ kind: "spend_confirmed", txHash: txA, lovelace: "1000000", observedAt: "2026-11-30T09:01:00.000Z" });
  let snap = mon.snapshot();
  record("S15a duplicate spend_confirmed (same txHash twice)", "snapshot counts UNIQUE confirmed spends (1) and 1,000,000 lovelace",
    `spendsConfirmed=${snap.spendsConfirmed}, confirmedWindowSpendLovelace=${snap.confirmedWindowSpendLovelace} (truth: 1 spend, 1,000,000)`,
    { spendsConfirmed: snap.spendsConfirmed, windowSpend: snap.confirmedWindowSpendLovelace },
    snap.spendsConfirmed === 2 ? "FINDING" : "PASS");
  // (b) out-of-order state_changed: nonce 5 then stale nonce 3
  mon.record({ kind: "state_changed", txHash: txA, detail: { nonce: 5, frozen: false }, observedAt: "2026-11-30T09:02:00.000Z" });
  mon.record({ kind: "state_changed", txHash: txB, detail: { nonce: 3, frozen: false }, observedAt: "2026-11-30T09:01:30.000Z" });
  snap = mon.snapshot();
  record("S15b out-of-order state_changed (nonce 5 then stale nonce 3)", "lastStateNonce is monotonic (stays 5)",
    `lastStateNonce=${snap.lastStateNonce} (truth: 5)`,
    { lastStateNonce: snap.lastStateNonce },
    snap.lastStateNonce === 3 ? "FINDING" : "PASS");
  // (c) out-of-order freeze/unfreeze
  mon.record({ kind: "wallet_frozen", txHash: txA, observedAt: "2026-11-30T09:03:00.000Z" });
  mon.record({ kind: "wallet_unfrozen", txHash: txB, observedAt: "2026-11-30T09:04:00.000Z" });
  mon.record({ kind: "wallet_frozen", txHash: txA, observedAt: "2026-11-30T09:03:00.000Z" }); // stale duplicate
  snap = mon.snapshot();
  record("S15c out-of-order freeze/unfreeze (stale frozen replayed after unfreeze)", "frozen flag reflects the LATEST event (false)",
    `frozen=${snap.frozen} (truth: false — wallet was unfrozen at 09:04)`,
    { frozen: snap.frozen },
    snap.frozen === true ? "FINDING" : "PASS");
  // (d) out-of-order spend_confirmed moves lastSpendAt backwards
  mon.record({ kind: "spend_confirmed", txHash: txB, lovelace: "2000000", observedAt: "2026-11-30T08:00:00.000Z" });
  snap = mon.snapshot();
  record("S15d out-of-order spend_confirmed (older timestamp last)", "lastSpendAt is the latest spend time (09:01)",
    `lastSpendAt=${snap.lastSpendAt} (truth: 09:01)`,
    { lastSpendAt: snap.lastSpendAt },
    snap.lastSpendAt === "2026-11-30T08:00:00.000Z" ? "FINDING" : "PASS");
  // (e) ring-buffer eviction drops history
  const small = new SentinelMonitor(5);
  for (let i = 0; i < 8; i++) {
    small.record({ kind: i < 2 ? "spend_confirmed" : "tx_confirmed", txHash: `0${i}`.repeat(32), lovelace: "1000000", observedAt: `2026-11-30T09:0${i}:00.000Z` });
  }
  const sSnap = small.snapshot();
  record("S15e ring-buffer eviction (maxEvents=5, 8 events incl. 2 confirmed spends)", "snapshot counts survive eviction (2 confirmed spends)",
    `eventsSeen=${sSnap.eventsSeen}, spendsConfirmed=${sSnap.spendsConfirmed} (truth: 8 events, 2 confirmed spends)`,
    { eventsSeen: sSnap.eventsSeen, spendsConfirmed: sSnap.spendsConfirmed },
    sSnap.spendsConfirmed === 0 ? "FINDING" : "PASS");
  // (f) "current window" spend is actually all-time
  const mon2 = new SentinelMonitor();
  mon2.record({ kind: "spend_confirmed", txHash: txA, lovelace: "5000000", observedAt: "2026-10-01T09:00:00.000Z" });
  mon2.record({ kind: "spend_confirmed", txHash: txB, lovelace: "1000000", observedAt: "2026-11-30T09:00:00.000Z" });
  const s2 = mon2.snapshot();
  record("S15f confirmedWindowSpendLovelace with a 60-day-old spend", "only the CURRENT window is summed (1,000,000)",
    `confirmedWindowSpendLovelace=${s2.confirmedWindowSpendLovelace} (truth for current window: 1,000,000; all-time: 6,000,000)`,
    { windowSpend: s2.confirmedWindowSpendLovelace },
    s2.confirmedWindowSpendLovelace === "6000000" ? "FINDING" : "PASS");
  // (g) no "unknown" bucket
  const mon3 = new SentinelMonitor();
  mon3.record({ kind: "spend_submitted", txHash: txA, lovelace: "1000000", observedAt: "2026-11-30T09:00:00.000Z" });
  const s3 = mon3.snapshot();
  record("S15g submitted but never confirmed/rejected", "snapshot distinguishes submitted / confirmed / rejected / UNKNOWN",
    `submitted=${s3.spendsSubmitted}, confirmed=${s3.spendsConfirmed}, rejected=${s3.spendsRejectedChain}, unknown=<no such field>`,
    { submitted: s3.spendsSubmitted, confirmed: s3.spendsConfirmed, rejected: s3.spendsRejectedChain },
    !("unknown" in s3) && s3.spendsSubmitted === 1 && s3.spendsConfirmed === 0 ? "FINDING" : "PASS");
}

await s1();
await s2();
await s3();
await s4();
await s5();
await s6();
await s7();
await s8();
await s9();
await s10();
await s11();
await s12();
await s15();

const findings = results.filter((r) => r.verdict === "FINDING").length;
const passes = results.filter((r) => r.verdict === "PASS").length;
const fails = results.filter((r) => r.verdict === "FAIL").length;
console.log(`\n===== MOCK SUMMARY =====\nPASS ${passes}  FINDING ${findings}  FAIL ${fails}`);
for (const r of results) console.log(`${r.verdict.padEnd(7)} ${r.scenario}`);
process.exit(fails === 0 ? 0 : 1);
