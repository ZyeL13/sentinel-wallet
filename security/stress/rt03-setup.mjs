#!/usr/bin/env node
/**
 * RED TEAM 03 — setup: ONE fresh disposable wallet on Preprod.
 *
 * Policy: maxTx 5 tADA, maxWindow 20 tADA, cooldown 60s, window 24h,
 * expiry +7d, destinations = owner only.
 * Funds: 20 tADA wallet + 10 tADA agent.
 *
 * Tolerates UTXO contention with RT-02/04/05 (same demo keys, same
 * Koios endpoint): every submission retries up to 3x with freshly
 * re-fetched UTXOs when the node reports BadInputsUTxO.
 *
 * State (public chain data only, no mnemonics) ->
 *   security/stress/rt03-state.json (0600)
 * Log -> security/stress/rt03-log-2026-11-30.jsonl
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  KoiosProvider,
  MeshTxBuilder,
  MeshWallet,
  awaitTransactionConfirmation,
  resolvePaymentKeyHash,
} from "@meshsdk/core";
import {
  buildSetupTx,
  encodeSentinelDatum,
  loadBlueprint,
  retryingFetcher,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";

const ROOT = new URL("../../", import.meta.url).pathname;
const LOG = `${ROOT}security/stress/rt03-log-2026-11-30.jsonl`;
const STATE_PATH = `${ROOT}security/stress/rt03-state.json`;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(`${ROOT}.demo-keys/agent.mnemonic`, "utf8").trim();

const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);

function log(obj) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...obj });
  console.log(line);
  appendFileSync(LOG, line + "\n");
}
function lovelaceOf(u) {
  return BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}
function pickUtxo(utxos, min, label) {
  const c = utxos
    .filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= min)
    .sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)));
  if (!c.length) throw new Error(`no ${label} UTXO >= ${min}`);
  return c[0];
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
async function submitAndConfirm(wallet, txHex, label) {
  const signed = await wallet.signTx(txHex, true);
  const hash = await submitTxWithRetry(provider, signed);
  await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
  log({ step: "submit", label, txHash: hash });
  return hash;
}
const isContention = (e) =>
  /BadInputsUTxO|inputs.*spent|UTxO.*not found|ValueNotConserved/i.test(
    e instanceof Error ? e.message : String(e),
  );
async function withContentionRetry(label, fn, attempts = 3) {
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      if (isContention(e) && i < attempts) {
        log({ step: "contention-retry", label, attempt: i, error: String(e.message).slice(0, 200) });
        await new Promise((r) => setTimeout(r, 5_000));
        continue;
      }
      throw e;
    }
  }
}

const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);
log({ step: "wallets", owner: owner.address, agent: agent.address });

const ownerUtxos0 = await provider.fetchAddressUTxOs(owner.address);
const ownerBalance = ownerUtxos0.reduce((s, u) => s + lovelaceOf(u), 0n);
log({ step: "owner-balance", lovelace: ownerBalance.toString() });
if (ownerBalance < 45_000_000n) throw new Error(`owner holds ${ownerBalance} — need >= 45 tADA`);

const policy = {
  ownerPkh: owner.pkh,
  agentPkh: agent.pkh,
  maxTxLovelace: 5_000_000n,
  maxWindowSpending: 20_000_000n,
  allowedDestinations: [owner.pkh],
  allowedAssetPolicies: [],
  agentExpiryMs: Date.now() + 7 * 24 * 3600_000,
  cooldownMs: 60_000,
  windowMs: 86_400_000,
  policyVersion: 1,
};

const setup = await withContentionRetry("setup", async () => {
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const seed = pickUtxo(ownerUtxos, 15_000_000n, "seed");
  const collateral = pickUtxo(
    ownerUtxos.filter((u) => u.input.txHash !== seed.input.txHash),
    5_000_000n, "collateral",
  );
  const s = await buildSetupTx(
    {
      config: { network: "Preprod", sentinelAddress: "", policyAddress: owner.address, policyNft: { policyId: "", assetNameHex: "53454e54494e454c" } },
      blueprint, policy, seedUtxo: seed, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address,
    },
    { fetcher: provider },
  );
  const setupTxHash = await submitAndConfirm(owner.wallet, s.txHex, "setup");
  return { ...s, setupTxHash };
});
const config = {
  network: "Preprod",
  sentinelAddress: setup.sentinelAddress,
  policyAddress: owner.address,
  policyNft: { policyId: setup.policyId, assetNameHex: "53454e54494e454c" },
};
log({ step: "setup-done", sentinelAddress: config.sentinelAddress, policyId: setup.policyId });

const fundTxHash = await withContentionRetry("fund-wallet", async () => {
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: owner.pkh });
  const txHex = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
    .txOut(config.sentinelAddress, [{ unit: "lovelace", quantity: "20000000" }])
    .txOutInlineDatumValue(walletDatum, "Mesh")
    .changeAddress(owner.address)
    .selectUtxosFrom(ownerUtxos)
    .complete();
  return submitAndConfirm(owner.wallet, txHex, "fund-wallet-20tADA");
});

const agentFundTxHash = await withContentionRetry("fund-agent", async () => {
  const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const txHex = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
    .txOut(agent.address, [{ unit: "lovelace", quantity: "10000000" }])
    .changeAddress(owner.address)
    .selectUtxosFrom(ownerUtxos)
    .complete();
  return submitAndConfirm(owner.wallet, txHex, "fund-agent-10tADA");
});

const state = {
  network: "Preprod",
  config,
  ownerAddress: owner.address,
  agentAddress: agent.address,
  setupTxHash: setup.setupTxHash,
  fundTxHash,
  agentFundTxHash,
  policy: {
    maxTxLovelace: "5000000",
    maxWindowSpending: "20000000",
    cooldownMs: 60000,
    windowMs: 86400000,
    agentExpiryMs: policy.agentExpiryMs,
  },
  createdAtMs: Date.now(),
};
writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
log({ step: "setup-complete", statePath: STATE_PATH });
