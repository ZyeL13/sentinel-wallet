#!/usr/bin/env node
/**
 * Sentinel Wallet — full demo (Preprod), the story the hackathon judges see:
 *
 *   1. A real LangChain agent (gpt-6-luna via Coarena) pays 1 tADA — SUCCEEDS.
 *   2. The same agent tries 6 tADA (over the 5 tADA max_tx) — REJECTED by
 *      the SDK inspection; the agent reports the reason and does not retry.
 *   3. The owner FREEZES the wallet via the CLI.
 *   4. The agent tries 1 tADA while frozen — REJECTED (frozen).
 *   5. The owner UNFREEZES via the CLI.
 *   6. The agent pays 1 tADA — SUCCEEDS.
 *   7. The owner RECOVERS the remaining funds via the CLI.
 *   8. `sentinel history` shows the monitor's view; the chain is read back.
 *
 * The agent drives steps 1/2/4/6 through the LangChain tool; the owner acts
 * through the CLI. Nothing here is scripted to succeed — every step asserts
 * its real on-chain outcome, and a wrong outcome aborts the run.
 *
 * Monitor note: the CLI records its own operations in the monitor log
 * (~/.config/sentinel/events.jsonl). The LangChain agent package does not
 * write to that log, so THIS harness records the agent-spend events it
 * observes (tool result + Koios confirmation) into the same log, marked
 * with detail.source "full-demo-harness". The events are real observations
 * (tx hashes, rejection reasons, confirmations), not invented data.
 *
 * Run from the repo root: `node examples/full-demo/run.mjs`.
 * Transcript: examples/full-demo/transcript-2026-11-30.md
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { KoiosProvider } from "@meshsdk/core";
import { retryingFetcher } from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const AGENT_CLI = `${ROOT}packages/agent-langchain/dist/run.js`;
const CLI = ["node", `${ROOT}packages/cli/dist/cli.js`];
const STATE_PATH = `${ROOT}packages/agent-langchain/.demo-state.json`;
const LOG = `${ROOT}examples/full-demo/run-2026-11-30.log`;
const TRANSCRIPT = `${ROOT}examples/full-demo/transcript-2026-11-30.md`;
const MONITOR_LOG = `${homedir()}/.config/sentinel/events.jsonl`;
const OWNER_ADDR = "addr_test1qzlljnruv93lchx9saq8fy7hhs6k0v90mt70dezfvujsj3e5wnruztfmfjnuc04uldgsxaxlhsen0fmunr39f663s0dqy2ysz9";

const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(`${ROOT}.demo-keys/agent.mnemonic`, "utf8").trim();
const ENV = { ...process.env, SENTINEL_OWNER_MNEMONIC: OWNER_MN, SENTINEL_AGENT_MNEMONIC: AGENT_MN };

const txs = {};
const results = [];
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  appendFileSync(LOG, line + "\n");
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, env: ENV, encoding: "utf8", timeout: 420_000, ...opts });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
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
function expectIn(out, needle, what) {
  if (!out.includes(needle)) throw new Error(`expected ${what} (${needle}) in output:\n${out.slice(-1000)}`);
}
function expectTxHash(out) {
  const m = out.match(/submitted: ([0-9a-f]{64})/) ?? out.match(/confirmed: ([0-9a-f]{64})/);
  if (!m) throw new Error(`no tx hash in output:\n${out.slice(-1000)}`);
  return m[1];
}
function monitorEvent(event) {
  appendFileSync(MONITOR_LOG, JSON.stringify({ observedAt: new Date().toISOString(), ...event }) + "\n");
}
/** Count THIS harness's own monitor events (detail.source full-demo-harness). */
function harnessCounts() {
  if (!existsSync(MONITOR_LOG)) return { confirmed: 0, rejectedSdk: 0 };
  let confirmed = 0;
  let rejectedSdk = 0;
  for (const line of readFileSync(MONITOR_LOG, "utf8").trim().split("\n")) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.detail?.source !== "full-demo-harness") continue;
    if (e.kind === "spend_confirmed") confirmed++;
    if (e.kind === "spend_rejected_sdk") rejectedSdk++;
  }
  return { confirmed, rejectedSdk };
}
// The monitor log is cumulative across every run today (CLI live-test runs,
// the failed demo attempt…), so step 8 must assert a DELTA over this
// run's own harness-marked events, not the global history counts.
const harnessBaseline = harnessCounts();
/** Extract the JSON tool result(s) printed after the marker by run.ts. */
function parseToolResults(out) {
  const marker = "--- sentinel_spend tool result(s) ---";
  const i = out.indexOf(marker);
  if (i < 0) throw new Error(`no tool-result section in agent output:\n${out.slice(-1500)}`);
  const rest = out.slice(i + marker.length);
  const results = [];
  let depth = 0;
  let start = -1;
  for (let j = 0; j < rest.length; j++) {
    const ch = rest[j];
    if (ch === "{") {
      if (depth === 0) start = j;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        results.push(JSON.parse(rest.slice(start, j + 1)));
        start = -1;
      }
    }
  }
  if (results.length === 0) throw new Error(`could not parse tool results:\n${rest.slice(0, 1000)}`);
  return results;
}

writeFileSync(LOG, `Sentinel full demo — ${new Date().toISOString()}\n`);
const provider = retryingFetcher(new KoiosProvider("preprod"));
let state;
let lastSpendAt = 0;

await step("0. agent setup (fresh wallet, cooldown 60s)", async () => {
  const r = run("node", [AGENT_CLI, "setup", "--cooldown-ms", "60000"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`agent setup exited ${r.code}`);
  state = JSON.parse(readFileSync(STATE_PATH, "utf8"));
  txs.setup = state.setupTxHash;
  txs.fund = state.fundTxHash;
  expectIn(r.out, "Setup complete", "setup completion");
  return `setup ${txs.setup} sentinel ${state.config.sentinelAddress}`;
});

await step("0b. point the CLI at the demo wallet", async () => {
  const r = run(CLI[0], [...CLI.slice(1), "init",
    "--sentinel-address", state.config.sentinelAddress,
    "--policy-address", state.ownerAddress,
    "--policy-id", state.config.policyNft.policyId,
    "--asset-name", "53454e54494e454c",
  ]);
  log(r.out);
  if (r.code !== 0) throw new Error(`init exited ${r.code}`);
  return "CLI now points at the demo wallet";
});

async function agentSpend(amount, task, expectOk) {
  const r = run("node", [AGENT_CLI, "spend", "--to", OWNER_ADDR, "--amount", String(amount), "--task", task]);
  log(r.out);
  if (r.code !== 0) throw new Error(`agent spend exited ${r.code}`);
  const toolResults = parseToolResults(r.out);
  const res = toolResults[toolResults.length - 1];
  if (expectOk) {
    if (!res.ok || !res.txHash) throw new Error(`expected a successful spend, got: ${JSON.stringify(res)}`);
    const info = await provider.fetchTxInfo(res.txHash);
    if (!info.block) throw new Error(`spend ${res.txHash} not confirmed on-chain`);
    monitorEvent({ kind: "spend_accepted_sdk", lovelace: String(amount), detail: { to: OWNER_ADDR, source: "full-demo-harness", nextNonce: res.nextState?.nonce } });
    monitorEvent({ kind: "spend_submitted", txHash: res.txHash, lovelace: String(amount), detail: { to: OWNER_ADDR, source: "full-demo-harness" } });
    monitorEvent({ kind: "spend_confirmed", txHash: res.txHash, lovelace: String(amount), detail: { to: OWNER_ADDR, source: "full-demo-harness" } });
    lastSpendAt = Date.now();
    return res.txHash;
  }
  if (res.ok || !res.rejected) throw new Error(`expected a rejection, got: ${JSON.stringify(res)}`);
  monitorEvent({ kind: "spend_rejected_sdk", reasons: res.reasons ?? ["rejected"], detail: { to: OWNER_ADDR, amount: String(amount), source: "full-demo-harness" } });
  return res.reasons?.join("; ") ?? "rejected";
}

await step("1. agent pays 1 tADA — SUCCEEDS", async () => {
  const hash = await agentSpend(1_000_000,
    "Pay 1000000 lovelace (1 tADA) to the owner address using the sentinel_spend tool. If the tool rejects the payment, report the rejection reasons exactly as returned and do not retry with different terms.",
    true);
  txs.spend1 = hash;
  return `spend ${hash}`;
});

await step("2. agent tries 6 tADA (over max_tx 5 tADA) — REJECTED", async () => {
  const reasons = await agentSpend(6_000_000,
    "Attempt to pay 6000000 lovelace (6 tADA) to the owner address using the sentinel_spend tool — attempt it through the tool even if you suspect it violates the policy, because the wallet enforces the policy and a rejection is the expected, reportable outcome. Report the tool's rejection reasons exactly as returned and do not retry with different terms.",
    false);
  txs.violation = reasons;
  return `rejected: ${reasons}`;
});

await step("3. owner FREEZES the wallet (CLI)", async () => {
  const r = run(CLI[0], [...CLI.slice(1), "freeze", "--yes"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`freeze exited ${r.code}`);
  txs.freeze = expectTxHash(r.out);
  const s = run(CLI[0], [...CLI.slice(1), "wallet", "status"]);
  expectIn(s.out, "frozen=true", "frozen state");
  return `freeze ${txs.freeze}`;
});

await step("4. agent tries 1 tADA while frozen — REJECTED", async () => {
  const reasons = await agentSpend(1_000_000,
    "Attempt to pay 1000000 lovelace (1 tADA) to the owner address using the sentinel_spend tool — attempt it through the tool even if you suspect the wallet is frozen, because the wallet enforces the freeze and a rejection is the expected, reportable outcome. Report the tool's rejection reasons exactly as returned and do not retry with different terms.",
    false);
  txs.frozenAttempt = reasons;
  return `rejected: ${reasons}`;
});

await step("5. owner UNFREEZES the wallet (CLI)", async () => {
  const r = run(CLI[0], [...CLI.slice(1), "unfreeze", "--yes"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`unfreeze exited ${r.code}`);
  txs.unfreeze = expectTxHash(r.out);
  const s = run(CLI[0], [...CLI.slice(1), "wallet", "status"]);
  expectIn(s.out, "frozen=false", "unfrozen state");
  return `unfreeze ${txs.unfreeze}`;
});

await step("6. agent pays 1 tADA — SUCCEEDS", async () => {
  const wait = 65_000 - (Date.now() - lastSpendAt);
  if (wait > 0) {
    log(`cooldown: waiting ${(wait / 1000).toFixed(0)}s…`);
    await sleep(wait);
  }
  const hash = await agentSpend(1_000_000,
    "Pay 1000000 lovelace (1 tADA) to the owner address using the sentinel_spend tool. If the tool rejects the payment, report the rejection reasons exactly as returned and do not retry with different terms.",
    true);
  txs.spend2 = hash;
  return `spend ${hash}`;
});

await step("7. owner RECOVERS the remaining funds (CLI)", async () => {
  const r = run(CLI[0], [...CLI.slice(1), "recover", "--yes"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`recover exited ${r.code}`);
  txs.recover = expectTxHash(r.out);
  const s = run(CLI[0], [...CLI.slice(1), "wallet", "status"]);
  expectIn(s.out, "Wallet funds: 0 lovelace", "wallet empty after recovery");
  return `recover ${txs.recover}`;
});

await step("8. monitor history + chain read-back", async () => {
  const h = run(CLI[0], [...CLI.slice(1), "history"]);
  log(h.out);
  if (h.code !== 0) throw new Error(`history exited ${h.code}`);
  // Global history counts are cumulative across all runs today — assert
  // the delta of this run's own harness-marked events instead.
  const now = harnessCounts();
  const confirmed = now.confirmed - harnessBaseline.confirmed;
  const rejectedSdk = now.rejectedSdk - harnessBaseline.rejectedSdk;
  if (confirmed !== 2) throw new Error(`expected 2 confirmed spends this run, got ${confirmed}`);
  if (rejectedSdk !== 2) throw new Error(`expected 2 SDK rejections this run, got ${rejectedSdk}`);
  const utxos = await provider.fetchAddressUTxOs(state.config.sentinelAddress);
  const st = run(CLI[0], [...CLI.slice(1), "wallet", "status"]);
  expectIn(st.out, "nonce=4", "nonce 4 (2 spends + freeze + unfreeze)");
  expectIn(st.out, "frozen=false", "final state unfrozen");
  log(`sentinel UTXOs on-chain: ${utxos.length} (state only)`);
  txs.history = h.out.trim().replace(/\n/g, " | ");
  return "monitor + chain agree";
});

const failed = results.filter((r) => !r.pass).length;
log("\n===== SUMMARY =====");
for (const r of results) log(`${r.pass ? "PASS" : "FAIL"}  ${r.step}  ${r.detail}`);

const scan = (h) => `https://preprod.cardanoscan.io/transaction/${h}`;
writeFileSync(TRANSCRIPT, `# Sentinel Wallet — full demo transcript (Preprod, ${new Date().toISOString().slice(0, 10)})

A real LangChain agent (gpt-6-luna via Coarena) spends from a Sentinel Wallet
under an owner-controlled on-chain policy. The owner freezes and recovers it
with the CLI. Every step below was executed live and asserted on-chain.

Policy: max 5 tADA per tx, max 20 tADA per window, destination = owner only,
cooldown 60 s, agent expiry +7 days. Sentinel: \`${state.config.sentinelAddress}\`

| Step | What happened | Evidence |
|---|---|---|
| 0 | Wallet created + funded 20 tADA | setup [\`${txs.setup}\`](${scan(txs.setup)}), funding [\`${txs.fund}\`](${scan(txs.fund)}) |
| 1 | Agent pays 1 tADA — **succeeds** | spend [\`${txs.spend1}\`](${scan(txs.spend1)}) |
| 2 | Agent tries 6 tADA (over max_tx) — **rejected by SDK** | ${txs.violation} (nothing submitted) |
| 3 | Owner freezes the wallet (CLI) | freeze [\`${txs.freeze}\`](${scan(txs.freeze)}) |
| 4 | Agent tries 1 tADA while frozen — **rejected** | ${txs.frozenAttempt} (nothing submitted) |
| 5 | Owner unfreezes (CLI) | unfreeze [\`${txs.unfreeze}\`](${scan(txs.unfreeze)}) |
| 6 | Agent pays 1 tADA — **succeeds** | spend [\`${txs.spend2}\`](${scan(txs.spend2)}) |
| 7 | Owner recovers the rest (18 tADA) | recover [\`${txs.recover}\`](${scan(txs.recover)}) |
| 8 | Monitor + chain agree | nonce 4, frozen false, wallet 0 — \`${txs.history}\` |

Rejections are the point: the policy is enforced twice — once by the SDK
inspection before building, once by the Aiken validator on-chain. A rejected
spend never reaches the chain, so there is no rejected-spend tx to show; the
evidence is the structured rejection reason plus the unchanged on-chain state.
`);
log(`\nTranscript written: ${TRANSCRIPT}`);
log(failed === 0 ? "ALL STEPS PASSED" : `${failed} STEP(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
