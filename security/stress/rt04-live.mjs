#!/usr/bin/env node
/**
 * RED TEAM 04 — live Preprod verification (scenarios 5, 13, 14 only).
 *
 * ONE disposable wallet, fresh setup:
 *   - setup + fund 20 tADA + agent 10 tADA (contention-tolerant: up to 3
 *     attempts, re-fetching owner UTXOs on BadInputsUTxO — RT-02/03/05
 *     run concurrently on the same demo keys),
 *   - LIVE S5: agent spend submitted through a wrapper that drops the
 *     response AFTER the node accepts it, via the REAL previewAndSubmit
 *     (CLI) — does the 60s confirmation fallback rescue it?
 *   - LIVE S13/S14: spawn rt04-crash-child.mjs (builds + submits a second
 *     spend, writes the hash to a file, then sleeps), SIGKILL it, then
 *     run rt04-reconcile.mjs as a FRESH process and check what it can
 *     recover — and whether the monitor log knows anything about the tx.
 *   - cleanup: recover remaining funds to the owner.
 *
 * Run: node security/stress/rt04-live.mjs
 * Log: security/stress/rt04-log-2026-11-30.jsonl (appended)
 *      security/stress/rt04-live-config.json (wallet config for the child)
 *      security/stress/rt04-crash-tx.json (hash file)
 *      security/stress/rt04-reconcile-result.json (fresh-process verdict)
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, execFile } from "node:child_process";
import {
  KoiosProvider,
  MeshTxBuilder,
  MeshWallet,
  resolvePaymentKeyHash,
} from "@meshsdk/core";
import {
  buildAgentSpendTx,
  buildRecoverTx,
  buildSetupTx,
  decodePolicyDatum,
  decodeSentinelDatum,
  encodeSentinelDatum,
  loadBlueprint,
  retryingFetcher,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";
import { previewAndSubmit } from "../../packages/cli/dist/tx.js";

const ROOT = new URL("../..", import.meta.url).pathname;
const LOG = `${ROOT}security/stress/rt04-log-2026-11-30.jsonl`;
const CONFIG_FILE = `${ROOT}security/stress/rt04-live-config.json`;
const CRASH_TX_FILE = `${ROOT}security/stress/rt04-crash-tx.json`;
const RECONCILE_RESULT = `${ROOT}security/stress/rt04-reconcile-result.json`;
const MONITOR_LOG = `${ROOT}security/stress/rt04-monitor-live.jsonl`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shortErr = (e) => (typeof e === "string" ? e : (e?.message ?? String(e))).replace(/\s+/g, " ").slice(0, 300);

const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(`${ROOT}.demo-keys/agent.mnemonic`, "utf8").trim();

function logLine(obj) {
  appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + "\n");
  console.log(`[${obj.scenario}] ${obj.verdict} — ${obj.actual}`);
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
const lovelaceOf = (u) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
function pickUtxo(utxos, min, label) {
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min)
    .sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)));
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min}`);
  return c[0];
}
async function submitAndConfirm(wallet, txHex, label) {
  const signed = await wallet.signTx(txHex, true);
  const hash = await submitTxWithRetry(provider, signed);
  const { awaitTransactionConfirmation } = await import("@meshsdk/core");
  await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
  console.log(`  ${label}: ${hash}`);
  return { signed, hash };
}
/** Retry a setup/funding step up to 3x, re-fetching UTXOs on BadInputsUTxO (parallel missions share the owner address). */
async function withContentionRetry(label, fn) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { return await fn(); }
    catch (e) {
      // Koios throws a bare JSON object, not an Error — stringify the whole thing.
      const text = typeof e === "string" ? e : JSON.stringify(e) ?? (e?.message ?? "");
      if (/BadInputsUTxO|already spent|All inputs are spent/i.test(text) && attempt < 3) {
        console.log(`  ${label}: contention (attempt ${attempt}), re-fetching UTXOs…`);
        await sleep(5000);
        continue;
      }
      throw e;
    }
  }
}
/** Smallest suitable ADA-only UTXO — other missions pick the LARGEST, so this decorrelates seed/collateral selection. */
function pickSmallestUtxo(utxos, min, label) {
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min)
    .sort((a, b) => Number(lovelaceOf(a) - lovelaceOf(b)));
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min}`);
  return c[0];
}

const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);
let config; let policy;

async function readState() {
  const utxos = await provider.fetchAddressUTxOs(config.sentinelAddress);
  let st = null; const walletUtxos = [];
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
  return { ...st, walletUtxos, policyUtxo: pUtxo, policy: decodePolicyDatum(pUtxo.output.plutusData) };
}

async function buildSpend(amount, snap) {
  const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
  const collateral = pickUtxo(agentUtxos, 5_000_000n, "collateral");
  const now = Date.now();
  const { txHex } = await buildAgentSpendTx(
    {
      config, blueprint, policy: snap.policy, state: snap.state,
      refs: { walletUtxo: snap.walletUtxos[0], stateUtxo: snap.utxo, policyUtxo: snap.policyUtxo, collateralUtxo: collateral, payerUtxos: agentUtxos },
      payments: [{ address: owner.address, recipientPkh: owner.pkh, lovelace: BigInt(amount) }],
      agentAddress: agent.address,
      validityLowerMs: now, validityUpperMs: now + 600_000,
    },
    { fetcher: provider },
  );
  return txHex;
}

// ---------------------------------------------------------------------------
// 0. Setup one disposable wallet (20 tADA, cooldown 0)
// ---------------------------------------------------------------------------
console.log("== LIVE setup ==");
await withContentionRetry("setup", async () => {
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  policy = {
    ownerPkh: owner.pkh, agentPkh: agent.pkh,
    maxTxLovelace: 5_000_000n, maxWindowSpending: 20_000_000n,
    allowedDestinations: [owner.pkh], allowedAssetPolicies: [],
    agentExpiryMs: Date.now() + 7 * 24 * 3600_000,
    cooldownMs: 0, windowMs: 86_400_000, policyVersion: 1,
  };
  const seed = pickSmallestUtxo(ownerUtxos, 15_000_000n, "seed");
  const collateral = pickSmallestUtxo(ownerUtxos.filter((u) => u.input.txHash !== seed.input.txHash), 5_000_000n, "collateral");
  const setup = await buildSetupTx(
    { config: { network: "Preprod", sentinelAddress: "", policyAddress: owner.address, policyNft: { policyId: "", assetNameHex: "53454e54494e454c" } }, blueprint, policy, seedUtxo: seed, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
    { fetcher: provider },
  );
  await submitAndConfirm(owner.wallet, setup.txHex, "setup");
  config = { network: "Preprod", sentinelAddress: setup.sentinelAddress, policyAddress: owner.address, policyNft: { policyId: setup.policyId, assetNameHex: "53454e54494e454c" } };
  writeFileSync(CONFIG_FILE, JSON.stringify({ config, policy: { ...policy, maxTxLovelace: policy.maxTxLovelace.toString(), maxWindowSpending: policy.maxWindowSpending.toString() } }, null, 2));
  console.log(`  sentinel: ${config.sentinelAddress}  policy: ${config.policyNft.policyId}`);
});
await withContentionRetry("funding", async () => {
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: owner.pkh });
  const fundTx = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
    .txOut(config.sentinelAddress, [{ unit: "lovelace", quantity: "20000000" }])
    .txOutInlineDatumValue(walletDatum, "Mesh")
    .txOut(agent.address, [{ unit: "lovelace", quantity: "10000000" }])
    .changeAddress(owner.address)
    .selectUtxosFrom(ownerUtxos)
    .complete();
  await submitAndConfirm(owner.wallet, fundTx, "funding");
});
writeFileSync(MONITOR_LOG, "");

// ---------------------------------------------------------------------------
// LIVE S5 — response lost after a successful submit (real previewAndSubmit)
// ---------------------------------------------------------------------------
console.log("\n== LIVE S5: response lost after successful submit ==");
await withContentionRetry("live-s5", async () => {
  const snap = await readState();
  const txHex = await buildSpend(1_000_000, snap);
  // Fault wrapper: delegate submitTx to the real provider ONCE, then throw
  // a connection error as if the response was lost. Reads pass through.
  let submitCalls = 0;
  const faulty = new Proxy(provider, {
    get(target, prop, receiver) {
      if (prop === "submitTx") {
        return async (signed) => {
          submitCalls++;
          const hash = await target.submitTx(signed);
          throw new Error("TxCmdTxSubmitConnectionError: Network.Socket.connect does not exist (emulated response loss)");
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const t0 = Date.now();
  let result = null; let cliErr = null;
  try {
    result = await previewAndSubmit(
      { wallet: agent.wallet, address: agent.address, pkh: agent.pkh },
      faulty, txHex, ["agent spend 1,000,000 lovelace (LIVE S5)"], true,
      { logPath: MONITOR_LOG, submittedKind: "spend_submitted", confirmedKind: "spend_confirmed", rejectedChainKind: "spend_rejected_chain", lovelace: "1000000" },
    );
  } catch (e) { cliErr = e; }
  const elapsed = Date.now() - t0;
  // Independent ground truth: fetchTxInfo + state read-back.
  const hash = result?.txHash;
  let onChain = false;
  if (hash) { try { await provider.fetchTxInfo(hash); onChain = true; } catch { onChain = false; } }
  const after = await readState();
  const monLog = readFileSync(MONITOR_LOG, "utf8");
  logLine({
    scenario: "LIVE S5 response lost after successful submit (Preprod)",
    expected: "previewAndSubmit 60s fallback rescues the tx; monitor records submitted+confirmed, NOT rejected; state advances nonce 0 -> 1",
    actual: cliErr
      ? `CLI threw after ${elapsed}ms: ${shortErr(cliErr)}; submitTx calls: ${submitCalls}; on-chain: ${onChain}; nonce now ${after.state.nonce}`
      : `CLI returned confirmed=${result?.confirmed} in ${elapsed}ms; submitTx calls: ${submitCalls}; on-chain: ${onChain}; nonce ${after.state.nonce}; monitor rejected: ${monLog.includes("spend_rejected_chain")}, confirmed: ${monLog.includes("spend_confirmed")}; hash ${hash}`,
    evidence: { txHash: hash ?? null, elapsedMs: elapsed, submitCalls, onChain, nonce: after.state.nonce, monitorRejected: monLog.includes("spend_rejected_chain"), monitorConfirmed: monLog.includes("spend_confirmed") },
    verdict: !cliErr && result?.confirmed && onChain && after.state.nonce === 1 ? "PASS" : "FINDING",
  });
});

// ---------------------------------------------------------------------------
// LIVE S13/S14 — crash immediately after submission, fresh-process reconcile
// ---------------------------------------------------------------------------
console.log("\n== LIVE S13/S14: crash after submit, fresh-process reconcile ==");
if (existsSync(CRASH_TX_FILE)) { const { unlinkSync } = await import("node:fs"); unlinkSync(CRASH_TX_FILE); }
if (existsSync(RECONCILE_RESULT)) { const { unlinkSync } = await import("node:fs"); unlinkSync(RECONCILE_RESULT); }
const child = spawn("node", [`${ROOT}security/stress/rt04-crash-child.mjs`], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
child.stdout.on("data", (d) => process.stdout.write(`  [child] ${d}`));
child.stderr.on("data", (d) => process.stdout.write(`  [child:err] ${d}`));
let crashHash = null;
for (let i = 0; i < 90; i++) { // up to 180s for the hash file to appear
  await sleep(2000);
  if (existsSync(CRASH_TX_FILE)) { crashHash = JSON.parse(readFileSync(CRASH_TX_FILE, "utf8")).txHash; break; }
}
if (!crashHash) {
  logLine({ scenario: "LIVE S13 crash after submit", expected: "child writes the tx hash, then is killed", actual: "child never wrote the hash file within 180s", evidence: {}, verdict: "FAIL" });
  child.kill("SIGKILL");
} else {
  console.log(`  child submitted ${crashHash}; killing it NOW (SIGKILL, mid-confirmation-wait)`);
  child.kill("SIGKILL");
  await sleep(1000);
  // Fresh process reconciliation.
  await new Promise((resolve, reject) => {
    execFile("node", [`${ROOT}security/stress/rt04-reconcile.mjs`], { cwd: ROOT }, (err, stdout, stderr) => {
      process.stdout.write(stdout);
      if (stderr) process.stdout.write(stderr);
      err ? reject(err) : resolve();
    });
  });
  const verdict = JSON.parse(readFileSync(RECONCILE_RESULT, "utf8"));
  const monLog = readFileSync(MONITOR_LOG, "utf8");
  const monitorKnowsTx = monLog.includes(crashHash);
  const after = await readState();
  logLine({
    scenario: "LIVE S13/S14 crash + restart reconciliation (Preprod)",
    expected: "fresh process determines the tx outcome from the chain (fetchTxInfo + state); monitor log has no record of the crashed tx",
    actual: `reconciler verdict: ${verdict.status} (fetchTxInfo ${verdict.fetchTxInfo}, state nonce ${verdict.nonce}, windowSpend ${verdict.windowSpend}); monitor log mentions crash tx: ${monitorKnowsTx}; state nonce now ${after.state.nonce}`,
    evidence: { txHash: crashHash, reconcilerStatus: verdict.status, fetchTxInfo: verdict.fetchTxInfo, nonce: verdict.nonce, windowSpend: verdict.windowSpend, monitorKnowsTx, finalNonce: after.state.nonce },
    verdict: verdict.status === "confirmed" && !monitorKnowsTx ? "FINDING" : (verdict.status === "confirmed" ? "PASS" : "FAIL"),
  });
}

// ---------------------------------------------------------------------------
// Cleanup: recover remaining funds
// ---------------------------------------------------------------------------
console.log("\n== LIVE cleanup: recover ==");
{
  const snap = await readState();
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const collateral = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const { txHex, recoveredLovelace } = await buildRecoverTx(
    { config, blueprint, policy, walletUtxos: snap.walletUtxos, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
    { fetcher: provider },
  );
  await submitAndConfirm(owner.wallet, txHex, "recover");
  const after = await readState();
  console.log(`  recovered ${recoveredLovelace} lovelace; final nonce ${after.state.nonce}, windowSpend ${after.state.windowSpend}, wallet UTXOs left ${after.walletUtxos.length} (state UTXO 2 tADA remains locked by design)`);
  logLine({
    scenario: "LIVE cleanup recover",
    expected: "remaining funds return to owner; state UTXO (2 tADA) remains",
    actual: `recovered ${recoveredLovelace} lovelace; final nonce ${after.state.nonce}, wallet UTXOs ${after.walletUtxos.length}`,
    evidence: { recoveredLovelace: recoveredLovelace.toString(), nonce: after.state.nonce },
    verdict: after.walletUtxos.length === 0 ? "PASS" : "FAIL",
  });
}
console.log("\nLIVE done.");
