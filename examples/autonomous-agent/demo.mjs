#!/usr/bin/env node
/**
 * Sentinel Wallet — end-to-end demo agent.
 *
 * Scenario (the brief's demo):
 *   1. Owner creates the wallet (mint Policy NFT + policy/state UTXOs)
 *   2. Owner funds the wallet (20 tADA)
 *   3. Agent makes an AUTHORISED spend (1 tADA to an allowed destination)
 *   4. Agent attempts an OVER-LIMIT spend → rejected by the SDK inspection
 *      BEFORE any transaction is built (the validator would reject it too)
 *   5. Owner FREEZES the wallet
 *   6. Agent attempts a spend while frozen → rejected by the SDK inspection
 *   7. Owner UNFREEZES, then RECOVERS the remaining funds
 *
 * Modes:
 *   node demo.mjs --dry-run   (default) Builds every transaction OFFLINE
 *                             with fixture UTXOs. No network, no keys, no
 *                             submission. Proves the assembly + inspection.
 *   node demo.mjs --live      Preprod. Needs:
 *                               SENTINEL_OWNER_MNEMONIC  (fresh Preprod mnemonic)
 *                               SENTINEL_AGENT_MNEMONIC  (fresh Preprod mnemonic)
 *                               SENTINEL_DEST_ADDRESS    (a Preprod address the agent may pay)
 *                             and tADA at the owner address (faucet:
 *                             https://docs.cardano.org/cardano-testnet/tools/faucet,
 *                             10,000 tADA / 24h / address).
 *                             Every step prints its tx hash + Cardanoscan link.
 *                             The script pauses for Enter before each
 *                             submission unless --yes is passed.
 *
 * This script never logs a mnemonic. Live mode exits loudly if the owner
 * address holds less than 25 tADA.
 */
import { createInterface } from "node:readline";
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
  encodeSentinelDatum,
  loadBlueprint,
  retryingFetcher,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";
import { findPolicyUtxo, findSentinelUtxos, lovelaceOf, pickUtxo } from "./demo-lib.mjs";

const LIVE = process.argv.includes("--live");
const YES = process.argv.includes("--yes");
const BLUEPRINT = new URL("../../contracts/plutus.json", import.meta.url).pathname;

const DEST_AMOUNT = 1_000_000n; // 1 tADA authorised spend
const OVER_LIMIT_AMOUNT = 6_000_000n; // > max_tx (5 tADA) — must be rejected
const FUND_AMOUNT = 20_000_000n; // 20 tADA wallet funding
const MAX_TX = 5_000_000n;
const MAX_WINDOW = 20_000_000n;

const results = [];
function record(step, status, detail) {
  results.push({ step, status, detail });
  console.log(`[${status}] ${step}${detail ? ` — ${detail}` : ""}`);
}

async function pause(msg) {
  if (YES) return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  await new Promise((resolve) => rl.question(`${msg} (Enter to continue, Ctrl-C to stop) `, () => {
    rl.close();
    resolve();
  }));
}

function wordsFromEnv(name) {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} is not set`);
  const words = raw.trim().split(/\s+/);
  if (![12, 15, 24].includes(words.length)) throw new Error(`${name} is not a 12/15/24-word mnemonic`);
  return words;
}

async function loadWallet(envVar, provider) {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: wordsFromEnv(envVar) },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, pkh: resolvePaymentKeyHash(address) };
}

async function submit(provider, wallet, txHex, label) {
  const signed = await wallet.signTx(txHex, true);
  // Retry while the chain tip is still behind the tx's invalidBefore slot
  // (submitter tip lag — see packages/sdk/src/submit.ts).
  const txHash = await submitTxWithRetry(provider, signed);
  record(label, "SUBMITTED", `https://preprod.cardanoscan.io/transaction/${txHash}`);
  await awaitTransactionConfirmation(provider, txHash, { timeoutMs: 180_000 });
  record(label, "CONFIRMED", txHash);
  return txHash;
}

// ---------------------------------------------------------------- dry run
async function dryRun() {
  console.log("Sentinel demo — DRY RUN (offline build, fixture UTXOs, no submission)\n");
  const { dryRunRefs, dryRunConfig, dryRunPolicy, dryRunState } = await import("./demo-lib.mjs");
  const blueprint = loadBlueprint(BLUEPRINT);
  const refs = await dryRunRefs();
  const config = dryRunConfig();
  const policy = dryRunPolicy();
  const state = dryRunState();
  const now = 1_764_003_600_000;

  // 3. Authorised spend builds.
  const spend = await buildAgentSpendTx(
    {
      config, blueprint, policy, state, refs,
      payments: [{ address: refs.agentAddress, recipientPkh: "bb".repeat(28), lovelace: DEST_AMOUNT }],
      agentAddress: refs.agentAddress,
      validityLowerMs: now, validityUpperMs: now + 600_000,
    },
    { offline: true },
  );
  record("authorised spend (1 tADA)", "BUILT", `${spend.txHex.length / 2} bytes, next nonce ${spend.nextState.nonce}`);

  // 4. Over-limit spend is rejected before building.
  try {
    await buildAgentSpendTx(
      {
        config, blueprint, policy, state, refs,
        payments: [{ address: refs.agentAddress, recipientPkh: "bb".repeat(28), lovelace: OVER_LIMIT_AMOUNT }],
        agentAddress: refs.agentAddress,
        validityLowerMs: now, validityUpperMs: now + 600_000,
      },
      { offline: true },
    );
    record("over-limit spend (6 tADA)", "UNEXPECTEDLY BUILT", "BUG — should have been rejected");
  } catch (e) {
    record("over-limit spend (6 tADA)", "REJECTED (SDK)", e.message.replace("spend rejected by SDK inspection: ", ""));
  }

  // 5. Freeze builds.
  const freeze = await buildFreezeTx(
    {
      config, blueprint, policy, state,
      stateUtxo: refs.stateUtxo, collateralUtxo: refs.collateralUtxo,
      ownerUtxos: refs.payerUtxos, ownerAddress: refs.ownerAddress,
    },
    "freeze", { offline: true },
  );
  record("owner freeze", "BUILT", `frozen=${freeze.nextState.frozen}, nonce ${freeze.nextState.nonce}`);

  // 6. Spend while frozen is rejected.
  try {
    await buildAgentSpendTx(
      {
        config, blueprint, policy,
        state: { ...state, frozen: true, nonce: 1 },
        refs, payments: [{ address: refs.agentAddress, recipientPkh: "bb".repeat(28), lovelace: DEST_AMOUNT }],
        agentAddress: refs.agentAddress,
        validityLowerMs: now, validityUpperMs: now + 600_000,
      },
      { offline: true },
    );
    record("spend while frozen", "UNEXPECTEDLY BUILT", "BUG — should have been rejected");
  } catch (e) {
    record("spend while frozen", "REJECTED (SDK)", e.message.replace("spend rejected by SDK inspection: ", ""));
  }

  // 7. Recovery builds.
  const recover = await buildRecoverTx(
    {
      config, blueprint, policy,
      walletUtxos: [refs.walletUtxo], collateralUtxo: refs.collateralUtxo,
      ownerUtxos: refs.payerUtxos, ownerAddress: refs.ownerAddress,
    },
    { offline: true },
  );
  record("owner recovery", "BUILT", `${recover.recoveredLovelace} lovelace back to owner`);

  // 1. Setup builds.
  const setup = await buildSetupTx(
    {
      config, blueprint, policy,
      seedUtxo: refs.seedUtxo, collateralUtxo: refs.collateralUtxo,
      ownerUtxos: refs.payerUtxos, ownerAddress: refs.ownerAddress,
    },
    { offline: true },
  );
  record("wallet setup (mint + policy + state)", "BUILT", `policy id ${setup.policyId.slice(0, 16)}…, sentinel ${setup.sentinelAddress.slice(0, 30)}…`);

  console.log("\nDry run complete — every transaction assembled offline; rejections happened before building.");
  console.log("Run with --live (and funded Preprod mnemonics) to execute the same steps on-chain.");
}

// ---------------------------------------------------------------- live
async function live() {
  console.log("Sentinel demo — LIVE on Cardano Preprod\n");
  const provider = retryingFetcher(new KoiosProvider("preprod"));
  const tip = await provider.fetchTip?.() ?? null;
  if (tip) record("Koios Preprod tip", "OK", `slot ${tip.abs_slot ?? tip.slot}, block ${tip.block_no ?? tip.block_height}`);
  const owner = await loadWallet("SENTINEL_OWNER_MNEMONIC", provider);
  const agent = await loadWallet("SENTINEL_AGENT_MNEMONIC", provider);
  // Destination defaults to the owner address (the 1 tADA comes back to the
  // owner); override with SENTINEL_DEST_ADDRESS for a third-party address.
  const destAddress = process.env.SENTINEL_DEST_ADDRESS ?? owner.address;
  const destPkh = resolvePaymentKeyHash(destAddress);
  record("owner", "READY", owner.address);
  record("agent", "READY", agent.address);
  record("destination", "READY", destAddress);

  let ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const ownerBalance = ownerUtxos.reduce((s, u) => s + lovelaceOf(u), 0n);
  if (ownerBalance < 25_000_000n) {
    throw new Error(`owner holds ${ownerBalance} lovelace — fund it with tADA first (faucet: docs.cardano.org, 10,000 tADA/24h). Need >= 25 tADA.`);
  }
  record("owner balance", "OK", `${ownerBalance} lovelace`);

  // The setup tx needs TWO distinct owner UTXOs (seed + collateral). A fresh
  // faucet address holds a single large UTXO, so split it first with a plain
  // self-transfer when fewer than two suitable UTXOs exist.
  if (ownerUtxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= 5_000_000n).length < 2) {
    await pause("Step 0: split the faucet UTXO so seed and collateral are distinct");
    const splitBuilder = new MeshTxBuilder({ fetcher: provider, network: "preprod", verbose: false });
    splitBuilder
      .txOut(owner.address, [{ unit: "lovelace", quantity: "100000000" }])
      .changeAddress(owner.address)
      .selectUtxosFrom(ownerUtxos);
    await submit(provider, owner.wallet, await splitBuilder.complete(), "UTXO split");
    ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  }

  const blueprint = loadBlueprint(BLUEPRINT);
  const policy = {
    ownerPkh: owner.pkh,
    agentPkh: agent.pkh,
    maxTxLovelace: MAX_TX,
    maxWindowSpending: MAX_WINDOW,
    allowedDestinations: [destPkh],
    allowedAssetPolicies: [],
    agentExpiryMs: Date.now() + 7 * 24 * 3600_000,
    cooldownMs: 3_600_000,
    windowMs: 432_000_000,
    policyVersion: 1,
  };
  const seedUtxo = pickUtxo(ownerUtxos, 15_000_000n, "seed");
  const collateralUtxo = pickUtxo(
    ownerUtxos.filter((u) => !(u.input.txHash === seedUtxo.input.txHash && u.input.outputIndex === seedUtxo.input.outputIndex)),
    5_000_000n,
    "collateral",
  );

  // 1. Setup.
  await pause("Step 1: create wallet (mint Policy NFT + policy/state UTXOs)");
  const setupConfig = {
    network: "Preprod", sentinelAddress: "", policyAddress: owner.address,
    policyNft: { policyId: "", assetNameHex: "53454e54494e454c" },
  };
  const setup = await buildSetupTx(
    { config: setupConfig, blueprint, policy, seedUtxo, collateralUtxo, ownerUtxos, ownerAddress: owner.address },
    { fetcher: provider },
  );
  await submit(provider, owner.wallet, setup.txHex, "wallet setup");
  const config = {
    network: "Preprod",
    sentinelAddress: setup.sentinelAddress,
    policyAddress: owner.address,
    policyNft: { policyId: setup.policyId, assetNameHex: "53454e54494e454c" },
  };
  record("sentinel address", "READY", setup.sentinelAddress);
  record("policy NFT", "READY", setup.policyId);

  // 2. Fund the wallet. (Re-fetch: the setup tx spent the seed/collateral
  // UTXOs, so the pre-setup list is stale.)
  await pause(`Step 2: fund wallet with ${FUND_AMOUNT} lovelace`);
  ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const fundBuilder = new MeshTxBuilder({ fetcher: provider, network: "preprod", verbose: false });
  const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: owner.pkh });
  fundBuilder
    .txOut(setup.sentinelAddress, [{ unit: "lovelace", quantity: FUND_AMOUNT.toString() }])
    .txOutInlineDatumValue(walletDatum, "Mesh")
    .changeAddress(owner.address)
    .selectUtxosFrom(ownerUtxos);
  await submit(provider, owner.wallet, await fundBuilder.complete(), "wallet funding");

  // 2b. Fund the agent address (fees + collateral come from the agent's own
  // UTXOs — the wallet never pays the agent's fees).
  await pause(`Step 2b: fund agent with 10 tADA (fees + collateral)`);
  ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const agentFundBuilder = new MeshTxBuilder({ fetcher: provider, network: "preprod", verbose: false });
  agentFundBuilder
    .txOut(agent.address, [{ unit: "lovelace", quantity: "10000000" }])
    .changeAddress(owner.address)
    .selectUtxosFrom(ownerUtxos);
  await submit(provider, owner.wallet, await agentFundBuilder.complete(), "agent funding");

  const readState = async () => {
    const { policy: livePolicy } = await findPolicyUtxo(provider, config);
    const { walletUtxos, stateUtxo, state } = await findSentinelUtxos(provider, config);
    return { livePolicy, walletUtxos, stateUtxo, state };
  };
  const spendNow = async (amount, label) => {
    const { livePolicy, walletUtxos, stateUtxo, state } = await readState();
    const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
    const agentCollateral = pickUtxo(agentUtxos, 5_000_000n, "collateral");
    const { utxo: policyUtxo } = await findPolicyUtxo(provider, config);
    const nowMs = Date.now();
    const { txHex } = await buildAgentSpendTx(
      {
        config, blueprint, policy: livePolicy, state,
        refs: { walletUtxo: walletUtxos[0], stateUtxo, policyUtxo, collateralUtxo: agentCollateral, payerUtxos: agentUtxos },
        payments: [{ address: destAddress, recipientPkh: destPkh, lovelace: amount }],
        agentAddress: agent.address,
        validityLowerMs: nowMs, validityUpperMs: nowMs + 600_000,
      },
      { fetcher: provider },
    );
    await submit(provider, agent.wallet, txHex, label);
  };

  // 3. Authorised spend.
  await pause("Step 3: agent spends 1 tADA (authorised)");
  await spendNow(DEST_AMOUNT, "authorised agent spend (1 tADA)");

  // 4. Over-limit spend — must be rejected by the SDK before building.
  console.log("\nStep 4: agent attempts 6 tADA (over max_tx) — expecting SDK rejection…");
  try {
    await spendNow(OVER_LIMIT_AMOUNT, "over-limit agent spend");
    record("over-limit spend", "UNEXPECTEDLY SUBMITTED", "BUG — the SDK should have rejected this");
  } catch (e) {
    record("over-limit spend (6 tADA)", "REJECTED (SDK)", String(e.message).slice(0, 160));
  }

  // 5. Freeze.
  await pause("Step 5: owner freezes the wallet");
  {
    const { livePolicy, stateUtxo, state } = await readState();
    const { txHex } = await buildFreezeTx(
      { config, blueprint, policy: livePolicy, state, stateUtxo, collateralUtxo, ownerUtxos: await provider.fetchAddressUTxOs(owner.address), ownerAddress: owner.address },
      "freeze", { fetcher: provider },
    );
    await submit(provider, owner.wallet, txHex, "owner freeze");
  }

  // 6. Spend while frozen — must be rejected.
  console.log("\nStep 6: agent attempts 1 tADA while frozen — expecting SDK rejection…");
  try {
    await spendNow(DEST_AMOUNT, "spend while frozen");
    record("spend while frozen", "UNEXPECTEDLY SUBMITTED", "BUG — the SDK should have rejected this");
  } catch (e) {
    record("spend while frozen", "REJECTED (SDK)", String(e.message).slice(0, 160));
  }

  // 7. Unfreeze + recover.
  await pause("Step 7: owner unfreezes, then recovers remaining funds");
  {
    const { livePolicy, stateUtxo, state } = await readState();
    const ownerUtxos2 = await provider.fetchAddressUTxOs(owner.address);
    const { txHex } = await buildFreezeTx(
      { config, blueprint, policy: livePolicy, state, stateUtxo, collateralUtxo: pickUtxo(ownerUtxos2, 5_000_000n, "collateral"), ownerUtxos: ownerUtxos2, ownerAddress: owner.address },
      "unfreeze", { fetcher: provider },
    );
    await submit(provider, owner.wallet, txHex, "owner unfreeze");
  }
  {
    const { livePolicy, walletUtxos } = await readState();
    const ownerUtxos3 = await provider.fetchAddressUTxOs(owner.address);
    const { txHex, recoveredLovelace } = await buildRecoverTx(
      { config, blueprint, policy: livePolicy, walletUtxos, collateralUtxo: pickUtxo(ownerUtxos3, 5_000_000n, "collateral"), ownerUtxos: ownerUtxos3, ownerAddress: owner.address },
      { fetcher: provider },
    );
    record("recovery amount", "READY", `${recoveredLovelace} lovelace`);
    await submit(provider, owner.wallet, txHex, "owner recovery");
  }

  console.log("\nLive demo complete. Every step above is on Preprod — verify each tx on Cardanoscan.");
}

async function main() {
  try {
    if (LIVE) await live();
    else await dryRun();
    console.log("\n— summary —");
    for (const r of results) console.log(`  ${r.status.padEnd(16)} ${r.step}`);
  } catch (e) {
    console.error(`\nFAILED: ${e?.message ?? JSON.stringify(e) ?? String(e)}`);
    if (e?.stack && e.message !== e.stack) console.error(e.stack);
    process.exit(1);
  }
}

main();
