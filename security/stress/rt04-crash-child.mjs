#!/usr/bin/env node
/**
 * RED TEAM 04 — crash child (scenario 13).
 *
 * Builds + submits ONE agent spend (1 tADA) on the live wallet from
 * rt04-live-config.json, writes the tx hash to rt04-crash-tx.json the
 * moment submit returns, then SLEEPS 120s simulating the confirmation
 * wait. The parent SIGKILLs this process during the sleep — i.e. the
 * process dies AFTER submission but BEFORE any confirmation handling or
 * monitor recording. It deliberately records NOTHING to any monitor log.
 *
 * Run only via rt04-live.mjs (which spawns + kills it).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { KoiosProvider, MeshWallet, resolvePaymentKeyHash, awaitTransactionConfirmation } from "@meshsdk/core";
import {
  buildAgentSpendTx,
  decodePolicyDatum,
  decodeSentinelDatum,
  loadBlueprint,
  retryingFetcher,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const CONFIG_FILE = `${ROOT}security/stress/rt04-live-config.json`;
const CRASH_TX_FILE = `${ROOT}security/stress/rt04-crash-tx.json`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const AGENT_MN = readFileSync(`${ROOT}.demo-keys/agent.mnemonic`, "utf8").trim();
const { config, policy: rawPolicy } = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
const policy = { ...rawPolicy, maxTxLovelace: BigInt(rawPolicy.maxTxLovelace), maxWindowSpending: BigInt(rawPolicy.maxWindowSpending) };

const agentWallet = new MeshWallet({
  networkId: 0, fetcher: provider, submitter: provider,
  key: { type: "mnemonic", words: AGENT_MN.split(/\s+/) },
});
await agentWallet.init();
const agentAddress = await agentWallet.getChangeAddress();
const agentPkh = resolvePaymentKeyHash(agentAddress);
const owner = { pkh: policy.ownerPkh };

const lovelaceOf = (u) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
function pickUtxo(utxos, min, label) {
  const c = utxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min)
    .sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)));
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min}`);
  return c[0];
}

let hash = null;
for (let attempt = 1; attempt <= 3 && !hash; attempt++) {
  try {
    const utxos = await provider.fetchAddressUTxOs(config.sentinelAddress);
    let st = null; const walletUtxos = [];
    for (const u of utxos) {
      if (!u.output.plutusData) continue;
      const d = decodeSentinelDatum(u.output.plutusData);
      if (d.kind === "SpendState") st = { utxo: u, state: d.state };
      else walletUtxos.push(u);
    }
    const policyUtxos = await provider.fetchAddressUTxOs(config.policyAddress);
    const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
    const pUtxo = policyUtxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit));
    const snapPolicy = decodePolicyDatum(pUtxo.output.plutusData);

    const agentUtxos = await provider.fetchAddressUTxOs(agentAddress);
    const collateral = pickUtxo(agentUtxos, 5_000_000n, "collateral");
    const now = Date.now();
    const { txHex } = await buildAgentSpendTx(
      {
        config, blueprint, policy: snapPolicy, state: st.state,
        refs: { walletUtxo: walletUtxos[0], stateUtxo: st.utxo, policyUtxo: pUtxo, collateralUtxo: collateral, payerUtxos: agentUtxos },
        payments: [{ address: config.policyAddress, recipientPkh: policy.ownerPkh, lovelace: 1_000_000n }],
        agentAddress,
        validityLowerMs: now, validityUpperMs: now + 600_000,
      },
      { fetcher: provider },
    );
    // Payment goes to the owner address (config.policyAddress holds the policy
    // NFT); the agent address is only the fee payer.
    const signed = await agentWallet.signTx(txHex, true);
    hash = await submitTxWithRetry(provider, signed);
  } catch (e) {
    // Parallel missions share the agent address; a spent collateral input
    // just means re-fetch and rebuild (up to 3 attempts).
    const text = typeof e === "string" ? e : JSON.stringify(e) ?? (e?.message ?? "");
    if (/BadInputsUTxO|already spent|All inputs are spent/i.test(text) && attempt < 3) {
      console.log(`contention on attempt ${attempt}, retrying…`);
      await sleep(5000);
      continue;
    }
    throw e;
  }
}
console.log(`submitted ${hash}`);
writeFileSync(CRASH_TX_FILE, JSON.stringify({ txHash: hash, submittedAt: new Date().toISOString() }, null, 2));
console.log("hash file written; now sleeping 120s (parent will SIGKILL during this wait)…");
await sleep(120_000);
console.log("survived the full sleep (parent did not kill in time — treat as untested)");
