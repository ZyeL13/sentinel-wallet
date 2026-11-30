#!/usr/bin/env node
/**
 * Sentinel Wallet — LangChain agent runner (CLI).
 *
 *   node dist/run.js setup [--cooldown-ms <ms>]
 *       Create a fresh wallet on Preprod (mint Policy NFT + policy/state
 *       UTXOs), fund it with 20 tADA, fund the agent with 10 tADA.
 *       Writes public chain data to .demo-state.json (never mnemonics).
 *       Cooldown defaults to 1h; the full demo passes 60s so the
 *       post-unfreeze spend does not have to wait an hour.
 *   node dist/run.js spend --to <addr> --amount <lovelace> [--task "..."] [--model <id>]
 *       Have the LLM agent execute the payment task via sentinel_spend.
 *   node dist/run.js status
 *       Read the live policy + spending state from the chain.
 *
 * Needs SENTINEL_OWNER_MNEMONIC + SENTINEL_AGENT_MNEMONIC in the
 * environment (Preprod throwaway mnemonics). They are never printed.
 * LLM: Coarena via the custom.coarena-answering account (see coarena.ts).
 */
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
import { createLiveAdapter } from "./adapter.js";
import { createSentinelAgent, runSentinelTask } from "./agent.js";
import { findPolicyUtxo, findSentinelUtxos, lovelaceOf, pickUtxo } from "./chain.js";
import { COARENA_DEFAULT_MODEL } from "./coarena.js";
import { createSentinelSpendTool } from "./sentinel-tool.js";
import { loadState, saveState } from "./state.js";
import type { DemoState } from "./state.js";

const BLUEPRINT = new URL("../../../contracts/plutus.json", import.meta.url).pathname;
const STATE_PATH = new URL("../.demo-state.json", import.meta.url).pathname;

const MAX_TX = 5_000_000n;
const MAX_WINDOW = 20_000_000n;
const FUND_AMOUNT = 20_000_000n;
const AGENT_FUND = 10_000_000n;

function wordsFromEnv(name: string): string[] {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} is not set`);
  const words = raw.trim().split(/\s+/);
  if (![12, 15, 24].includes(words.length)) {
    throw new Error(`${name} is not a 12/15/24-word mnemonic`);
  }
  return words;
}

async function loadWallet(envVar: string, provider: KoiosProvider) {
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

async function submit(
  provider: KoiosProvider,
  wallet: MeshWallet,
  txHex: string,
  label: string,
): Promise<string> {
  const signed = await wallet.signTx(txHex, true);
  const txHash = await submitTxWithRetry(provider, signed);
  console.log(`[SUBMITTED] ${label} — https://preprod.cardanoscan.io/transaction/${txHash}`);
  await awaitTransactionConfirmation(provider, txHash, { timeoutMs: 180_000 });
  console.log(`[CONFIRMED] ${label} — ${txHash}`);
  return txHash;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

async function cmdSetup(args: string[]): Promise<void> {
  const cooldownMs = Number(flag(args, "--cooldown-ms") ?? "3600000");
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0) {
    throw new Error("--cooldown-ms must be a non-negative integer");
  }
  console.log("Sentinel LangChain agent — SETUP on Cardano Preprod\n");
  const provider = retryingFetcher(new KoiosProvider("preprod"));
  const owner = await loadWallet("SENTINEL_OWNER_MNEMONIC", provider);
  const agent = await loadWallet("SENTINEL_AGENT_MNEMONIC", provider);
  console.log(`[READY] owner — ${owner.address}`);
  console.log(`[READY] agent — ${agent.address}`);

  let ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const ownerBalance = ownerUtxos.reduce((s, u) => s + lovelaceOf(u), 0n);
  if (ownerBalance < 45_000_000n) {
    throw new Error(`owner holds ${ownerBalance} lovelace — need >= 45 tADA (setup + 20 tADA funding + 10 tADA agent funding + fees)`);
  }
  console.log(`[OK] owner balance — ${ownerBalance} lovelace`);

  if (ownerUtxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= 5_000_000n).length < 2) {
    console.log("[STEP] splitting a UTXO so seed and collateral are distinct…");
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
    allowedDestinations: [owner.pkh],
    allowedAssetPolicies: [],
    agentExpiryMs: Date.now() + 7 * 24 * 3600_000,
    cooldownMs,
    windowMs: 432_000_000,
    policyVersion: 1,
  };
  const seedUtxo = pickUtxo(ownerUtxos, 15_000_000n, "seed");
  const collateralUtxo = pickUtxo(
    ownerUtxos.filter(
      (u) => !(u.input.txHash === seedUtxo.input.txHash && u.input.outputIndex === seedUtxo.input.outputIndex),
    ),
    5_000_000n,
    "collateral",
  );
  const setupConfig = {
    network: "Preprod" as const,
    sentinelAddress: "",
    policyAddress: owner.address,
    policyNft: { policyId: "", assetNameHex: "53454e54494e454c" },
  };
  const setup = await buildSetupTx(
    { config: setupConfig, blueprint, policy, seedUtxo, collateralUtxo, ownerUtxos, ownerAddress: owner.address },
    { fetcher: provider },
  );
  const setupTxHash = await submit(provider, owner.wallet, setup.txHex, "wallet setup");
  const config = {
    network: "Preprod" as const,
    sentinelAddress: setup.sentinelAddress,
    policyAddress: owner.address,
    policyNft: { policyId: setup.policyId, assetNameHex: "53454e54494e454c" },
  };
  console.log(`[READY] sentinel address — ${setup.sentinelAddress}`);
  console.log(`[READY] policy NFT — ${setup.policyId}`);

  ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const fundBuilder = new MeshTxBuilder({ fetcher: provider, network: "preprod", verbose: false });
  const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: owner.pkh });
  fundBuilder
    .txOut(setup.sentinelAddress, [{ unit: "lovelace", quantity: FUND_AMOUNT.toString() }])
    .txOutInlineDatumValue(walletDatum, "Mesh")
    .changeAddress(owner.address)
    .selectUtxosFrom(ownerUtxos);
  const fundTxHash = await submit(provider, owner.wallet, await fundBuilder.complete(), "wallet funding");

  ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
  const agentFundBuilder = new MeshTxBuilder({ fetcher: provider, network: "preprod", verbose: false });
  agentFundBuilder
    .txOut(agent.address, [{ unit: "lovelace", quantity: AGENT_FUND.toString() }])
    .changeAddress(owner.address)
    .selectUtxosFrom(ownerUtxos);
  const agentFundTxHash = await submit(provider, owner.wallet, await agentFundBuilder.complete(), "agent funding");

  const state: DemoState = {
    network: "Preprod",
    config,
    ownerAddress: owner.address,
    agentAddress: agent.address,
    setupTxHash,
    fundTxHash,
    agentFundTxHash,
    createdAtMs: Date.now(),
  };
  saveState(STATE_PATH, state);
  console.log(`\nSetup complete. State saved to .demo-state.json (public chain data only).`);
  console.log(`Policy: max ${MAX_TX} lovelace/tx, max ${MAX_WINDOW} lovelace/window, destination = owner address.`);
}

async function cmdStatus(): Promise<void> {
  const state = loadState(STATE_PATH);
  const provider = retryingFetcher(new KoiosProvider("preprod"));
  const { policy } = await findPolicyUtxo(provider, state.config);
  const { walletUtxos, stateUtxo, state: spendState } = await findSentinelUtxos(provider, state.config);
  const walletBalance = walletUtxos.reduce((s, u) => s + lovelaceOf(u), 0n);
  console.log("Sentinel Wallet — live status (Preprod)");
  console.log(`  sentinel address : ${state.config.sentinelAddress}`);
  console.log(`  policy NFT       : ${state.config.policyNft.policyId}`);
  console.log(`  wallet balance   : ${walletBalance} lovelace (${walletUtxos.length} UTXO)`);
  console.log(`  policy max/tx    : ${policy.maxTxLovelace} lovelace`);
  console.log(`  policy max/window: ${policy.maxWindowSpending} lovelace`);
  console.log(`  allowed dests    : ${policy.allowedDestinations.length} (owner only in demo)`);
  console.log(`  agent expiry     : ${new Date(Number(policy.agentExpiryMs)).toISOString()}`);
  console.log(`  state nonce      : ${spendState.nonce}`);
  console.log(`  window spend     : ${spendState.windowSpend} lovelace`);
  console.log(`  last spend       : ${spendState.lastSpendMs === 0 ? "never" : new Date(spendState.lastSpendMs).toISOString()}`);
  console.log(`  frozen           : ${spendState.frozen}`);
  void stateUtxo;
}

async function cmdSpend(args: string[]): Promise<void> {
  const to = flag(args, "--to");
  const amountStr = flag(args, "--amount");
  if (!to || !amountStr) throw new Error("usage: spend --to <addr> --amount <lovelace> [--task \"...\"] [--model <id>]");
  const amount = Number(amountStr);
  if (!Number.isInteger(amount) || amount <= 0) throw new Error("--amount must be a positive integer (lovelace)");
  const model = flag(args, "--model") ?? process.env.COARENA_MODEL ?? COARENA_DEFAULT_MODEL;
  // --to/--amount are authoritative: a custom --task replaces the default
  // prompt, so the concrete payment details must be appended to it —
  // otherwise the model has no address to pay and invents one
  // (observed 2026-11-30: the full demo's task said "the owner address"
  // and Luna called the tool with the placeholder "addr_test1_owner").
  const taskBase =
    flag(args, "--task") ??
    `Pay ${amount} lovelace to ${to} from the Sentinel Wallet using the sentinel_spend tool. ` +
      `If the tool rejects the payment, report the rejection reasons exactly as returned and do not retry with different terms.`;
  const task =
    `${taskBase}\n\nPayment details (use exactly these): pay ${amount} lovelace to ${to} using the sentinel_spend tool. ` +
    `Do not substitute a different address or amount.`;

  const state = loadState(STATE_PATH);
  const provider = retryingFetcher(new KoiosProvider("preprod"));
  const owner = await loadWallet("SENTINEL_OWNER_MNEMONIC", provider);
  const agent = await loadWallet("SENTINEL_AGENT_MNEMONIC", provider);
  if (owner.address !== state.ownerAddress || agent.address !== state.agentAddress) {
    throw new Error("mnemonic addresses do not match .demo-state.json — wrong keys or stale state; re-run setup");
  }
  console.log(`[READY] model — ${model}`);
  console.log(`[READY] task — ${task}`);

  const blueprint = loadBlueprint(BLUEPRINT);
  const adapter = await createLiveAdapter(
    {
      config: state.config,
      blueprint,
      provider,
      agentAddress: agent.address,
      agentWallet: agent.wallet,
    },
    agent.pkh,
  );
  const tool = createSentinelSpendTool(adapter);
  const agentGraph = await createSentinelAgent([tool], { model });
  const { finalMessage, toolResults } = await runSentinelTask(agentGraph, task);
  console.log("\n--- agent reply ---");
  console.log(finalMessage);
  console.log("\n--- sentinel_spend tool result(s) ---");
  for (const r of toolResults) console.log(JSON.stringify(r, null, 2));
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  try {
    if (cmd === "setup") await cmdSetup(args);
    else if (cmd === "status") await cmdStatus();
    else if (cmd === "spend") await cmdSpend(args);
    else {
      console.log("usage: sentinel-langchain <setup|status|spend> [options]");
      console.log("  setup                                   create + fund a wallet on Preprod");
      console.log("  status                                  live policy + state");
      console.log("  spend --to <addr> --amount <lovelace> [--task \"...\"] [--model <id>]");
      process.exit(cmd ? 1 : 0);
    }
  } catch (e) {
    console.error(`\nFAILED: ${e instanceof Error ? e.message : String(e)}`);
    if (e instanceof Error && e.stack) console.error(e.stack);
    process.exit(1);
  }
}

main();
