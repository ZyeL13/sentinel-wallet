#!/usr/bin/env node
/**
 * RT-06 L2c finish — Run A was killed by a runtime restart during L2c's
 * cooldown wait. The L2c wallet is at nonce 3, unfrozen, lastSpendMs L0,
 * and the bypass window [L0+600k, L1+600k) opens at 11:28:35 UTC.
 * This script rebuilds the final spend NOW (lb = L0+602s, inside the window),
 * waits until the target, submits, and verifies on-chain.
 * L2c sentinel addr + policyId recovered from the setup tx via Koios tx_utxos.
 */
import { readFileSync, appendFileSync } from "node:fs";
import { KoiosProvider, MeshWallet, resolvePaymentKeyHash } from "@meshsdk/core";
import {
  buildAgentSpendTx,
  decodePolicyDatum,
  decodeSentinelDatum,
  loadBlueprint,
  retryingFetcher,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const LOG = `${ROOT}security/stress/rt06-l2c-finish.log`;
function log(m) {
  const l = `[${new Date().toISOString()}] ${m}`;
  console.log(l);
  appendFileSync(LOG, l + "\n");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(`${ROOT}security/stress/.rt06-agent.mnemonic`, "utf8").trim();
const SENTINEL = "addr_test1wq5ul4vx0ex2adfkrzh9smhwp2nae42pyltg8crxk0gcnmcycdvm0";
const POLICY_ID = "5d576778b0d5399fba841d7abd156ae38828d598514f53f17d5a9d93";
const L0 = 1796037515000;
const L1 = 1796037544000;
const TARGET = L0 + 602_000; // inside [L0+600k, L1+600k) = [11:28:35, 11:29:04) UTC

const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);

async function loadWallet(mn) {
  const w = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: mn.split(/\s+/) } });
  await w.init();
  const a = await w.getChangeAddress();
  return { wallet: w, address: a, pkh: resolvePaymentKeyHash(a) };
}
function lovelaceOf(u) {
  return BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}

const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);
const config = { network: "Preprod", sentinelAddress: SENTINEL, policyAddress: owner.address, policyNft: { policyId: POLICY_ID, assetNameHex: "53454e54494e454c" } };

const utxos = await provider.fetchAddressUTxOs(SENTINEL);
let stateUtxo = null, state = null;
const walletUtxos = [];
for (const u of utxos) {
  if (!u.output.plutusData) continue;
  const d = decodeSentinelDatum(u.output.plutusData);
  if (d.kind === "SpendState") { stateUtxo = u; state = d.state; } else walletUtxos.push(u);
}
const pUtxos = await provider.fetchAddressUTxOs(owner.address);
const nftUnit = `${POLICY_ID}53454e54494e454c`;
const policyUtxo = pUtxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit));
const policy = decodePolicyDatum(policyUtxo.output.plutusData);
log(`L2c state before final spend: nonce ${state.nonce} frozen ${state.frozen} lastSpendMs ${state.lastSpendMs} windowSpend ${state.windowSpend}; funds: ${walletUtxos.map((u) => lovelaceOf(u)).join(",")}; L0=${L0} L1=${L1} TARGET lb=${TARGET} (${new Date(TARGET).toISOString()})`);

const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
const collateral = agentUtxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= 5_000_000n).sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)))[0];
if (!collateral) throw new Error("no agent collateral UTXO >= 5M");
const { txHex } = await buildAgentSpendTx(
  {
    config, blueprint, policy, state,
    refs: { walletUtxo: walletUtxos[0], stateUtxo, policyUtxo, collateralUtxo: collateral, payerUtxos: agentUtxos },
    payments: [{ address: owner.address, recipientPkh: owner.pkh, lovelace: 1_000_000n }],
    agentAddress: agent.address,
    validityLowerMs: TARGET,
    validityUpperMs: TARGET + 600_000,
  },
  { fetcher: provider },
);
const signed = await agent.wallet.signTx(txHex, true);
log(`final spend BUILT + SIGNED (lb ${TARGET}); waiting until ${new Date(TARGET).toISOString()} to submit`);
const waitMs = TARGET - Date.now();
if (waitMs > 0) await sleep(waitMs);
const hash = await submitTxWithRetry(provider, signed);
log(`final spend SUBMITTED: ${hash}`);
let confirmed = false;
for (let i = 0; i < 18; i++) {
  try {
    const info = await provider.fetchTxInfo(hash);
    if (info) { confirmed = true; break; }
  } catch {}
  await sleep(10_000);
}
log(`final spend ${confirmed ? "CONFIRMED on chain" : "NOT confirmed after 180s"}`);
const utxos2 = await provider.fetchAddressUTxOs(SENTINEL);
for (const u of utxos2) {
  if (!u.output.plutusData) continue;
  const d = decodeSentinelDatum(u.output.plutusData);
  if (d.kind === "SpendState") {
    log(`L2c state after: nonce ${d.state.nonce} frozen ${d.state.frozen} lastSpendMs ${d.state.lastSpendMs} windowSpend ${d.state.windowSpend} windowStart ${d.state.windowStartMs}`);
  }
}
if (confirmed) {
  if (TARGET < L1 + 600_000) log(`!!! POLICY VIOLATION: L2c spend CONFIRMED at lb ${TARGET} < L1+cooldown ${L1 + 600_000} — the mixed freeze payment never updated last_spend_ms`);
  else log("spend confirmed but lb was past L1+cooldown — inconclusive");
}
log("L2c finish done");
