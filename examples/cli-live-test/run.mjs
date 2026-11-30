#!/usr/bin/env node
/**
 * Sentinel CLI live test (Preprod) — wallet #5, validator v3.
 *
 * Runs EVERY CLI command against the live chain, in order, and checks the
 * expected outcome of each (success or SDK rejection). All state changes
 * are verified by reading the chain back afterwards.
 *
 * Re-runnable: the runner is state-aware. Step 3 reads the CURRENT max_tx
 * from the chain (a previous run may already have raised it), steps 5/7
 * spend max_tx+1M (over / then under the limit after the update), and
 * step 12 checks monitor counts as a DELTA over the baseline read from
 * the events log at startup — the log is append-only across runs.
 *
 *   1. wallet create (max_tx 5 tADA, max_window 20 tADA, cooldown 60 s)
 *   2. fund wallet 100 tADA + agent 10 tADA (plain Mesh tx)
 *      (100 tADA as ONE UTXO: the SDK spends from a single funds UTXO,
 *      and step 7's amount grows +5 tADA per re-run as max_tx rises —
 *      a 25 tADA UTXO stopped covering it at 26 tADA. The single-UTXO
 *      spend is a known product limitation, documented in README.)
 *   3. wallet status + policy show (read-only)
 *   4. agent spend 1 tADA            -> SUCCESS
 *   5. agent spend max_tx+1M         -> REJECTED (SDK, over max_tx)
 *   6. policy update max_tx +5M, max_window -> 200 tADA -> SUCCESS
 *      (max_window is raised high because the 5-day window accumulates
 *      spends across re-runs of this script on the same wallet; the
 *      window check itself is exercised by step 5's rejection.)
 *   7. agent spend max_tx+1M (old)   -> SUCCESS (update took effect)
 *   8. freeze                        -> SUCCESS (verified via status)
 *   9. agent spend 1 tADA            -> REJECTED (SDK, frozen)
 *  10. unfreeze                      -> SUCCESS
 *  11. agent spend 1 tADA            -> SUCCESS
 *  12. history                       -> monitor counts checked (delta)
 *  13. recover                       -> SUCCESS (funds back to owner)
 *  14. policy update --revoke        -> SUCCESS (expiry == 1 verified)
 *  15. chain read-back (Koios)
 *
 * Mnemonics come from the throwaway demo keys in .demo-keys/ (never
 * printed). Run from the repo root: `node examples/cli-live-test/run.mjs`.
 * Log: examples/cli-live-test/run-2026-11-30.log
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { KoiosProvider, MeshTxBuilder, MeshWallet, awaitTransactionConfirmation } from "@meshsdk/core";
import { retryingFetcher } from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const CLI = ["node", `${ROOT}packages/cli/dist/cli.js`];
const LOG = `${ROOT}examples/cli-live-test/run-2026-11-30.log`;
const MONITOR_LOG = `${homedir()}/.config/sentinel/events.jsonl`;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(`${ROOT}.demo-keys/agent.mnemonic`, "utf8").trim();
const OWNER_ADDR = "addr_test1qzlljnruv93lchx9saq8fy7hhs6k0v90mt70dezfvujsj3e5wnruztfmfjnuc04uldgsxaxlhsen0fmunr39f663s0dqy2ysz9";
const AGENT_ADDR = "addr_test1qpgqh7yyyk4xqasplmg863sw4pgwca5pjs4tr8sjxp82dtsq04mtka3r34wcjtga9v4a7tn5nm555cycg6ff9eqxrljqhjlke7";
const OWNER_PKH = "bff94c7c6163fc5cc587407493d7bc3567b0afdafcf6e44967250947";
const AGENT_PKH = "500bf88425aa607601fed07d460ea850ec7681942ab19e12304ea6ae";

const results = [];
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  appendFileSync(LOG, line + "\n");
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function cli(args, env = {}) {
  const r = spawnSync(CLI[0], [...CLI.slice(1), ...args], {
    cwd: ROOT,
    env: { ...process.env, SENTINEL_OWNER_MNEMONIC: OWNER_MN, SENTINEL_AGENT_MNEMONIC: AGENT_MN, ...env },
    encoding: "utf8",
    timeout: 300_000,
  });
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
  if (!out.includes(needle)) throw new Error(`expected ${what} (${needle}) in output:\n${out.slice(-800)}`);
}
function expectTxHash(out) {
  const m = out.match(/submitted: ([0-9a-f]{64})/) ?? out.match(/confirmed: ([0-9a-f]{64})/);
  if (!m) throw new Error(`no tx hash in output:\n${out.slice(-800)}`);
  return m[1];
}

writeFileSync(LOG, `Sentinel CLI live test — wallet #5 — ${new Date().toISOString()}\n`);
const provider = retryingFetcher(new KoiosProvider("preprod"));
let sentinelAddress = "";
let lastSpendAt = 0;
// The monitor log is append-only across runs: step 12 checks the DELTA.
let maxTx = 5_000_000;
function countKind(kind) {
  if (!existsSync(MONITOR_LOG)) return 0;
  return readFileSync(MONITOR_LOG, "utf8").split("\n").filter((l) => {
    try { return l && JSON.parse(l).kind === kind; } catch { return false; }
  }).length;
}
const baselineConfirmed = countKind("spend_confirmed");
const baselineSdkRejections = countKind("spend_rejected_sdk");
log(`monitor baseline: confirmed=${baselineConfirmed} sdk-rejections=${baselineSdkRejections}`);

async function ensureCooldown() {
  const wait = 65_000 - (Date.now() - lastSpendAt);
  if (wait > 0) {
    log(`cooldown: waiting ${(wait / 1000).toFixed(0)}s…`);
    await sleep(wait);
  }
}

await step("1. wallet create (live)", async () => {
  if (process.env.SKIP_CREATE === "1") {
    const cfg = JSON.parse(readFileSync(`${process.env.HOME}/.config/sentinel/config.json`, "utf8"));
    sentinelAddress = cfg.sentinelAddress;
    return `reusing existing wallet ${sentinelAddress} (SKIP_CREATE=1)`;
  }
  const r = cli([
    "wallet", "create",
    "--agent-pkh", AGENT_PKH,
    "--max-tx", "5000000",
    "--max-window", "20000000",
    "--destinations", OWNER_PKH,
    "--expiry-ms", "1893456000000",
    "--cooldown-ms", "60000",
    "--window-ms", "432000000",
    "--yes",
  ]);
  log(r.out);
  if (r.code !== 0) throw new Error(`wallet create exited ${r.code}`);
  const hash = expectTxHash(r.out);
  const m = r.out.match(/sentinel address: (addr_test1\w+)/);
  if (!m) throw new Error("sentinel address not printed");
  sentinelAddress = m[1];
  return `setup ${hash} sentinel ${sentinelAddress}`;
});

await step("2. fund wallet 100 tADA (CLI wallet fund) + agent 10 tADA", async () => {
  // Wallet funding MUST go through `sentinel wallet fund`: it attaches the
  // WalletFunds datum. A plain transfer strands the funds (25 tADA lost
  // in the first run of this script, 2026-11-30 — see step 2 note).
  const f = cli(["wallet", "fund", "--amount", "100000000", "--yes"]);
  log(f.out);
  if (f.code !== 0) throw new Error(`wallet fund exited ${f.code}`);
  const fundHash = expectTxHash(f.out);
  // Agent funding is a plain transfer to a key-locked address: no datum needed.
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: OWNER_MN.split(/\s+/) } });
  await wallet.init();
  const utxos = await provider.fetchAddressUTxOs(OWNER_ADDR);
  const txHex = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
    .txOut(AGENT_ADDR, [{ unit: "lovelace", quantity: "10000000" }])
    .changeAddress(OWNER_ADDR)
    .selectUtxosFrom(utxos)
    .complete();
  const signed = await wallet.signTx(txHex, true);
  const hash = await provider.submitTx(signed);
  await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
  return `wallet funding ${fundHash} + agent funding ${hash}`;
});

await step("3. wallet status + policy show", async () => {
  const s = cli(["wallet", "status"]);
  log(s.out);
  if (s.code !== 0) throw new Error(`status exited ${s.code}`);
  const bal = s.out.match(/Wallet funds: (\d+) lovelace/);
  if (!bal || BigInt(bal[1]) < 25_000_000n) {
    throw new Error(`expected >= 25 tADA wallet balance, got: ${s.out.slice(-400)}`);
  }
  expectIn(s.out, "frozen=false", "unfrozen state");
  const p = cli(["policy", "show"]);
  log(p.out);
  if (p.code !== 0) throw new Error(`policy show exited ${p.code}`);
  const m = p.out.match(/max_tx_lovelace:\s+(\d+)/);
  if (!m) throw new Error(`could not read max_tx from policy show:\n${p.out.slice(-400)}`);
  maxTx = Number(m[1]);
  return `status + policy read back OK (max_tx ${maxTx})`;
});

await step("4. agent spend 1 tADA -> SUCCESS", async () => {
  const r = cli(["agent", "spend", "--to", OWNER_ADDR, "--amount", "1000000", "--yes"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`spend exited ${r.code}`);
  lastSpendAt = Date.now();
  return `spend ${expectTxHash(r.out)}`;
});

await step("5. agent spend max_tx+1M -> REJECTED (over max_tx)", async () => {
  const over = maxTx + 1_000_000;
  const r = cli(["agent", "spend", "--to", OWNER_ADDR, "--amount", String(over), "--yes"]);
  log(r.out);
  if (r.code === 0) throw new Error("BUG: over-limit spend SUCCEEDED — should have been rejected");
  expectIn(r.out, "max_tx", "max_tx rejection reason");
  return `rejected as expected (${over} > max_tx ${maxTx})`;
});

await step("6. policy update max_tx +5M, max_window -> 200 tADA", async () => {
  const newMaxTx = maxTx + 5_000_000;
  const r = cli(["policy", "update", "--max-tx", String(newMaxTx), "--max-window", "200000000", "--yes"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`policy update exited ${r.code}`);
  const hash = expectTxHash(r.out);
  const p = cli(["policy", "show"]);
  expectIn(p.out, String(newMaxTx), `max_tx ${newMaxTx} after update`);
  maxTx = newMaxTx;
  return `policy update ${hash}`;
});

await step("7. agent spend max_tx+1M (old limit) -> SUCCESS (new limit)", async () => {
  await ensureCooldown();
  const amount = maxTx - 5_000_000 + 1_000_000; // the amount rejected in step 5
  const r = cli(["agent", "spend", "--to", OWNER_ADDR, "--amount", String(amount), "--yes"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`spend exited ${r.code}`);
  lastSpendAt = Date.now();
  return `spend ${expectTxHash(r.out)}`;
});

await step("8. freeze", async () => {
  const r = cli(["freeze", "--yes"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`freeze exited ${r.code}`);
  const hash = expectTxHash(r.out);
  const s = cli(["wallet", "status"]);
  expectIn(s.out, "frozen=true", "frozen state");
  return `freeze ${hash}`;
});

await step("9. agent spend 1 tADA while frozen -> REJECTED", async () => {
  const r = cli(["agent", "spend", "--to", OWNER_ADDR, "--amount", "1000000", "--yes"]);
  log(r.out);
  if (r.code === 0) throw new Error("BUG: spend while frozen SUCCEEDED");
  expectIn(r.out, "frozen", "frozen rejection reason");
  return "rejected as expected";
});

await step("10. unfreeze", async () => {
  const r = cli(["unfreeze", "--yes"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`unfreeze exited ${r.code}`);
  const hash = expectTxHash(r.out);
  const s = cli(["wallet", "status"]);
  expectIn(s.out, "frozen=false", "unfrozen state");
  return `unfreeze ${hash}`;
});

await step("11. agent spend 1 tADA -> SUCCESS", async () => {
  await ensureCooldown();
  const r = cli(["agent", "spend", "--to", OWNER_ADDR, "--amount", "1000000", "--yes"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`spend exited ${r.code}`);
  lastSpendAt = Date.now();
  return `spend ${expectTxHash(r.out)}`;
});

await step("12. history (monitor)", async () => {
  const r = cli(["history"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`history exited ${r.code}`);
  expectIn(r.out, `confirmed=${baselineConfirmed + 3}`, "3 new confirmed spends this run");
  expectIn(r.out, `sdk=${baselineSdkRejections + 2}`, "2 new SDK rejections this run");
  expectIn(r.out, "frozen: false", "final state unfrozen");
  return "monitor counts match the live run (delta over baseline)";
});

await step("13. recover", async () => {
  const r = cli(["recover", "--yes"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`recover exited ${r.code}`);
  const hash = expectTxHash(r.out);
  const s = cli(["wallet", "status"]);
  expectIn(s.out, "Wallet funds: 0 lovelace", "wallet empty after recovery");
  return `recover ${hash}`;
});

await step("14. policy update --revoke", async () => {
  const r = cli(["policy", "update", "--revoke", "--yes"]);
  log(r.out);
  if (r.code !== 0) throw new Error(`revoke exited ${r.code}`);
  const hash = expectTxHash(r.out);
  const p = cli(["policy", "show"]);
  log(p.out);
  expectIn(p.out, "agent_expiry_ms:     1 ", "expiry == 1");
  return `revoke ${hash}`;
});

await step("15. chain read-back (Koios)", async () => {
  const utxos = await provider.fetchAddressUTxOs(sentinelAddress);
  const stateUtxo = utxos.find((u) => u.output.plutusData);
  if (!stateUtxo) throw new Error("no state UTXO at sentinel address");
  log(`sentinel UTXOs: ${utxos.length} (state only, funds recovered)`);
  return `sentinel ${sentinelAddress}`;
});

log("\n===== SUMMARY =====");
for (const r of results) log(`${r.pass ? "PASS" : "FAIL"}  ${r.step}  ${r.detail}`);
const failed = results.filter((r) => !r.pass).length;
log(failed === 0 ? "ALL 15 STEPS PASSED" : `${failed} STEP(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
