#!/usr/bin/env node
/**
 * Sentinel CLI — owner administration + agent spending.
 *
 * Read-only: init, wallet status, policy show, history.
 * Transactions (need --yes to submit; otherwise dry-run preview):
 *   wallet create   — mint Policy NFT + create policy/state UTXOs (owner)
 *   agent spend     — agent spend within policy (agent key)
 *   policy update   — new agent / limits / expiry / destinations (owner)
 *   freeze / unfreeze / recover (owner)
 *
 * The CLI never prints mnemonics or private keys. Mnemonics come from the
 * environment (SENTINEL_OWNER_MNEMONIC / SENTINEL_AGENT_MNEMONIC).
 */
import { MeshTxBuilder, resolvePaymentKeyHash } from "@meshsdk/core";
import { SentinelMonitor } from "@sentinel-wallet/monitor";
import {
  buildAgentSpendTx,
  buildFreezeTx,
  buildRecoverTx,
  buildSetupTx,
  encodePolicyDatum,
  loadBlueprint,
  validatePolicyDatum,
} from "@sentinel-wallet/sdk";
import type { PolicyDatum } from "@sentinel-wallet/sdk";
import { readFileSync } from "node:fs";
import { defaultMonitorLogPath, loadConfig, saveConfig, type CliConfig } from "./config.js";
import { formatStatus, makeProvider, readWalletStatus } from "./status.js";
import {
  fetchUtxos,
  findPolicyUtxo,
  findSentinelUtxos,
  loadSigner,
  lovelaceOf,
  pickUtxo,
  previewAndSubmit,
} from "./tx.js";

const HELP = `sentinel — Sentinel Wallet admin CLI (Cardano Preprod)

Read-only:
  sentinel init --sentinel-address <addr> --policy-address <addr> --policy-id <hex> --asset-name <hex> [--provider koios|blockfrost]
  sentinel wallet status
  sentinel policy show
  sentinel history

Transactions (dry-run preview by default; add --yes to sign + submit):
  sentinel wallet create --agent-pkh <hex> --max-tx <lovelace> --max-window <lovelace> --destinations <hex,hex> --expiry-ms <ms> [--cooldown-ms <ms>] [--window-ms <ms>] [--blueprint <path>]
  sentinel agent spend --to <bech32> --amount <lovelace> [--blueprint <path>]
  sentinel policy update [--agent-pkh <hex>] [--max-tx <lovelace>] [--max-window <lovelace>] [--destinations <hex,hex>] [--expiry-ms <ms>] [--cooldown-ms <ms>] [--window-ms <ms>] [--revoke]
  sentinel freeze
  sentinel unfreeze
  sentinel recover

Config: ~/.config/sentinel/config.json (mode 0600, addresses only — never keys).
Keys come from the environment at signing time (SENTINEL_OWNER_MNEMONIC, SENTINEL_AGENT_MNEMONIC).
`;

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

function requireConfig(): CliConfig {
  const config = loadConfig();
  if (!config) fail("not initialised: run `sentinel wallet create` or `sentinel init` first");
  return config;
}

function blueprintPath(args: string[]): string {
  return flag(args, "--blueprint") ?? "./contracts/plutus.json";
}

function parseHexArg(value: string | undefined, name: string): string {
  if (!value || !/^[0-9a-f]+$/.test(value) || value.length !== 56) {
    fail(`${name} must be a 28-byte hex hash (56 hex chars)`);
  }
  return value.toLowerCase();
}

function parseBigintArg(value: string | undefined, name: string): bigint | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) fail(`${name} must be a non-negative integer`);
  return BigInt(value);
}

function parseIntArg(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) fail(`${name} must be a non-negative integer`);
  return n;
}

async function cmdInit(args: string[]): Promise<void> {
  const sentinelAddress = flag(args, "--sentinel-address");
  const policyAddress = flag(args, "--policy-address");
  const policyId = flag(args, "--policy-id");
  const assetNameHex = flag(args, "--asset-name");
  const provider = flag(args, "--provider") ?? "koios";
  if (!sentinelAddress || !policyAddress || !policyId || !assetNameHex) {
    fail("init needs --sentinel-address, --policy-address, --policy-id and --asset-name");
  }
  if (provider !== "koios" && provider !== "blockfrost") fail("--provider must be koios or blockfrost");
  if (!/^[0-9a-f]{56}$/.test(policyId)) fail("--policy-id must be a 28-byte hex policy id");
  const config: CliConfig = {
    network: "Preprod",
    sentinelAddress,
    policyAddress,
    policyNft: { policyId, assetNameHex },
    provider,
    monitorLogPath: defaultMonitorLogPath(),
  };
  saveConfig(config);
  console.log("initialised. Config written (mode 0600, addresses only).");
  console.log(`sentinel address: ${sentinelAddress}`);
  console.log(`policy address:   ${policyAddress}`);
  console.log(`provider:         ${provider}`);
}

async function cmdWalletStatus(): Promise<void> {
  const config = requireConfig();
  const status = await readWalletStatus(makeProvider(config), config).catch((e: Error) => fail(e.message));
  console.log(formatStatus(status));
}

async function cmdPolicyShow(): Promise<void> {
  const config = requireConfig();
  const status = await readWalletStatus(makeProvider(config), config).catch((e: Error) => fail(e.message));
  if (!status.policy) {
    fail("policy not found or unreadable on-chain (see `sentinel wallet status`)");
  }
  const p = status.policy;
  console.log(`policy_version:      ${p.policyVersion}`);
  console.log(`owner_pkh:           ${p.ownerPkh}`);
  console.log(`agent_pkh:           ${p.agentPkh}`);
  console.log(`max_tx_lovelace:     ${p.maxTxLovelace}`);
  console.log(`max_window_spending: ${p.maxWindowSpending}`);
  console.log(`allowed_destinations (${p.allowedDestinations.length}):`);
  for (const d of p.allowedDestinations) console.log(`  - ${d}`);
  console.log(`allowed_asset_policies (${p.allowedAssetPolicies.length}):`);
  for (const a of p.allowedAssetPolicies) console.log(`  - ${a}`);
  console.log(`agent_expiry_ms:     ${p.agentExpiryMs} (${new Date(p.agentExpiryMs).toISOString()})`);
  console.log(`cooldown_ms:         ${p.cooldownMs}`);
  console.log(`window_ms:           ${p.windowMs}`);
}

function cmdHistory(): void {
  const config = requireConfig();
  let log = "";
  try {
    log = readFileSync(config.monitorLogPath, "utf8");
  } catch {
    console.log("no events recorded yet.");
    return;
  }
  const monitor = new SentinelMonitor();
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    try {
      monitor.record(JSON.parse(line) as never);
    } catch {
      // Skip a corrupt line; the log is append-only and local.
    }
  }
  const s = monitor.snapshot();
  console.log(`events: ${s.eventsSeen}`);
  console.log(`spends: accepted-sdk=${s.spendsAcceptedSdk} submitted=${s.spendsSubmitted} confirmed=${s.spendsConfirmed}`);
  console.log(`rejected: sdk=${s.spendsRejectedSdk} chain=${s.spendsRejectedChain}`);
  console.log(`confirmed window spend: ${s.confirmedWindowSpendLovelace} lovelace`);
  console.log(`last spend: ${s.lastSpendAt ?? "never"}`);
  console.log(`frozen: ${s.frozen ?? "unknown"}  policy_version: ${s.policyVersion ?? "unknown"}`);
}

async function cmdWalletCreate(args: string[]): Promise<void> {
  const agentPkh = parseHexArg(flag(args, "--agent-pkh"), "--agent-pkh");
  const maxTx = parseBigintArg(flag(args, "--max-tx"), "--max-tx");
  const maxWindow = parseBigintArg(flag(args, "--max-window"), "--max-window");
  const destinations = (flag(args, "--destinations") ?? "")
    .split(",")
    .filter(Boolean)
    .map((d) => parseHexArg(d.trim(), "--destinations entry"));
  const expiryMs = parseIntArg(flag(args, "--expiry-ms"), "--expiry-ms");
  const cooldownMs = parseIntArg(flag(args, "--cooldown-ms"), "--cooldown-ms") ?? 3_600_000;
  const windowMs = parseIntArg(flag(args, "--window-ms"), "--window-ms") ?? 432_000_000;
  if (maxTx === undefined || maxWindow === undefined || expiryMs === undefined || destinations.length === 0) {
    fail("wallet create needs --agent-pkh, --max-tx, --max-window, --destinations and --expiry-ms");
  }
  const provider = makeProvider(
    loadConfig() ?? {
      network: "Preprod",
      sentinelAddress: "",
      policyAddress: "",
      policyNft: { policyId: "", assetNameHex: "53454e54494e454c" },
      provider: "koios",
      monitorLogPath: defaultMonitorLogPath(),
    },
  );
  const owner = await loadSigner("SENTINEL_OWNER_MNEMONIC", provider);
  const ownerUtxos = await fetchUtxos(provider, owner.address);
  const seedUtxo = pickUtxo(ownerUtxos, 15_000_000n, "seed");
  const collateralUtxo = pickUtxo(
    ownerUtxos.filter((u) => u.input.txHash !== seedUtxo.input.txHash),
    5_000_000n,
    "collateral",
  );
  const policy: PolicyDatum = {
    ownerPkh: owner.pkh,
    agentPkh,
    maxTxLovelace: maxTx,
    maxWindowSpending: maxWindow,
    allowedDestinations: destinations,
    allowedAssetPolicies: [],
    agentExpiryMs: expiryMs,
    cooldownMs,
    windowMs,
    policyVersion: 1,
  };
  const problems = validatePolicyDatum(policy);
  if (problems.length > 0) fail(`invalid policy: ${problems.join("; ")}`);
  const blueprint = loadBlueprint(blueprintPath(args));
  const config: CliConfig = {
    network: "Preprod",
    sentinelAddress: "",
    policyAddress: owner.address,
    policyNft: { policyId: "", assetNameHex: "53454e54494e454c" },
    provider: "koios",
    monitorLogPath: defaultMonitorLogPath(),
  };
  const { txHex, policyId, sentinelAddress } = await buildSetupTx(
    {
      config,
      blueprint,
      policy,
      seedUtxo,
      collateralUtxo,
      ownerUtxos,
      ownerAddress: owner.address,
    },
    { fetcher: provider },
  );
  const submitted = await previewAndSubmit(
    owner,
    provider,
    txHex,
    [
      `mint Policy NFT (policy id ${policyId})`,
      `policy UTXO at owner address ${owner.address}`,
      `state UTXO at sentinel address ${sentinelAddress}`,
      `agent: ${agentPkh}`,
      `max_tx ${maxTx} lovelace, max_window ${maxWindow} lovelace`,
      `expiry ${new Date(expiryMs).toISOString()}`,
    ],
    hasFlag(args, "--yes"),
  );
  if (submitted) {
    const saved: CliConfig = {
      network: "Preprod",
      sentinelAddress,
      policyAddress: owner.address,
      policyNft: { policyId, assetNameHex: "53454e54494e454c" },
      provider: "koios",
      monitorLogPath: defaultMonitorLogPath(),
    };
    saveConfig(saved);
    console.log("wallet created and config saved.");
    console.log(`sentinel address: ${sentinelAddress}`);
    console.log(`policy NFT policy id: ${policyId}`);
  }
}

async function cmdAgentSpend(args: string[]): Promise<void> {
  const config = requireConfig();
  const to = flag(args, "--to");
  const amount = parseBigintArg(flag(args, "--amount"), "--amount");
  if (!to || amount === undefined || amount <= 0n) fail("agent spend needs --to <bech32> and --amount <lovelace> (> 0)");
  const provider = makeProvider(config);
  const agent = await loadSigner("SENTINEL_AGENT_MNEMONIC", provider);
  const { utxo: policyUtxo, policy } = await findPolicyUtxo(provider, config);
  const { walletUtxos, stateUtxo, state } = await findSentinelUtxos(provider, config);
  if (walletUtxos.length === 0) fail("no wallet-funds UTXO at the sentinel address");
  if (agent.pkh !== policy.agentPkh) {
    fail("the agent key in SENTINEL_AGENT_MNEMONIC does not match the policy agent_pkh");
  }
  const agentUtxos = await fetchUtxos(provider, agent.address);
  const collateralUtxo = pickUtxo(agentUtxos, 5_000_000n, "collateral");
  const nowMs = Date.now();
  const recipientPkh = resolvePaymentKeyHash(to);
  const blueprint = loadBlueprint(blueprintPath(args));
  const { txHex, nextState, totalSpend } = await buildAgentSpendTx(
    {
      config,
      blueprint,
      policy,
      state,
      refs: {
        walletUtxo: walletUtxos[0],
        stateUtxo,
        policyUtxo,
        collateralUtxo,
        payerUtxos: agentUtxos,
      },
      payments: [{ address: to, recipientPkh, lovelace: amount }],
      agentAddress: agent.address,
      validityLowerMs: nowMs,
      validityUpperMs: nowMs + 600_000,
    },
    { fetcher: provider },
  );
  await previewAndSubmit(
    agent,
    provider,
    txHex,
    [
      `pay ${amount} lovelace to ${to} (pkh ${recipientPkh})`,
      `total spend ${totalSpend} lovelace (max_tx ${policy.maxTxLovelace})`,
      `next state: nonce ${nextState.nonce}, window_spend ${nextState.windowSpend}`,
      `validity ${new Date(nowMs).toISOString()} .. +10m`,
    ],
    hasFlag(args, "--yes"),
  );
}

async function cmdPolicyUpdate(args: string[]): Promise<void> {
  const config = requireConfig();
  const provider = makeProvider(config);
  const owner = await loadSigner("SENTINEL_OWNER_MNEMONIC", provider);
  const { utxo: policyUtxo, policy: current } = await findPolicyUtxo(provider, config);
  if (owner.pkh !== current.ownerPkh) {
    fail("the owner key in SENTINEL_OWNER_MNEMONIC does not match the policy owner_pkh");
  }
  const revoke = hasFlag(args, "--revoke");
  const next: PolicyDatum = {
    ...current,
    agentPkh: parseHexArg(flag(args, "--agent-pkh") ?? current.agentPkh, "--agent-pkh"),
    maxTxLovelace: parseBigintArg(flag(args, "--max-tx"), "--max-tx") ?? current.maxTxLovelace,
    maxWindowSpending:
      parseBigintArg(flag(args, "--max-window"), "--max-window") ?? current.maxWindowSpending,
    allowedDestinations:
      flag(args, "--destinations") !== undefined
        ? flag(args, "--destinations")!.split(",").filter(Boolean).map((d) => parseHexArg(d.trim(), "--destinations entry"))
        : current.allowedDestinations,
    agentExpiryMs: revoke
      ? 1
      : (parseIntArg(flag(args, "--expiry-ms"), "--expiry-ms") ?? current.agentExpiryMs),
    cooldownMs: parseIntArg(flag(args, "--cooldown-ms"), "--cooldown-ms") ?? current.cooldownMs,
    windowMs: parseIntArg(flag(args, "--window-ms"), "--window-ms") ?? current.windowMs,
  };
  const problems = validatePolicyDatum(next);
  if (problems.length > 0) fail(`invalid policy: ${problems.join("; ")}`);
  const ownerUtxos = await fetchUtxos(provider, owner.address);
  const builder = new MeshTxBuilder({ fetcher: provider, network: "preprod", verbose: false });
  const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
  builder
    .txIn(policyUtxo.input.txHash, policyUtxo.input.outputIndex, policyUtxo.output.amount, policyUtxo.output.address)
    .txOut(owner.address, [
      { unit: "lovelace", quantity: lovelaceOf(policyUtxo).toString() },
      { unit: nftUnit, quantity: "1" },
    ])
    .txOutInlineDatumValue(encodePolicyDatum(next), "Mesh")
    .requiredSignerHash(owner.pkh)
    .selectUtxosFrom(ownerUtxos)
    .changeAddress(owner.address);
  const txHex = await builder.complete();
  await previewAndSubmit(
    owner,
    provider,
    txHex,
    [
      revoke ? "REVOKE agent (expiry set to 1 = already expired)" : "update policy",
      `agent: ${current.agentPkh} -> ${next.agentPkh}`,
      `max_tx ${current.maxTxLovelace} -> ${next.maxTxLovelace}`,
      `max_window ${current.maxWindowSpending} -> ${next.maxWindowSpending}`,
      `expiry ${new Date(next.agentExpiryMs).toISOString()}`,
      `destinations: ${next.allowedDestinations.length}`,
    ],
    hasFlag(args, "--yes"),
  );
}

async function cmdFreeze(args: string[], kind: "freeze" | "unfreeze"): Promise<void> {
  const config = requireConfig();
  const provider = makeProvider(config);
  const owner = await loadSigner("SENTINEL_OWNER_MNEMONIC", provider);
  const { policy } = await findPolicyUtxo(provider, config);
  const { stateUtxo, state } = await findSentinelUtxos(provider, config);
  if (owner.pkh !== policy.ownerPkh) {
    fail("the owner key in SENTINEL_OWNER_MNEMONIC does not match the policy owner_pkh");
  }
  const ownerUtxos = await fetchUtxos(provider, owner.address);
  const collateralUtxo = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const blueprint = loadBlueprint(blueprintPath(args));
  const { txHex, nextState } = await buildFreezeTx(
    {
      config,
      blueprint,
      policy,
      state,
      stateUtxo,
      collateralUtxo,
      ownerUtxos,
      ownerAddress: owner.address,
    },
    kind,
    { fetcher: provider },
  );
  await previewAndSubmit(
    owner,
    provider,
    txHex,
    [`${kind} wallet`, `next state: frozen=${nextState.frozen}, nonce=${nextState.nonce}`],
    hasFlag(args, "--yes"),
  );
}

async function cmdRecover(args: string[]): Promise<void> {
  const config = requireConfig();
  const provider = makeProvider(config);
  const owner = await loadSigner("SENTINEL_OWNER_MNEMONIC", provider);
  const { policy } = await findPolicyUtxo(provider, config);
  const { walletUtxos } = await findSentinelUtxos(provider, config);
  if (owner.pkh !== policy.ownerPkh) {
    fail("the owner key in SENTINEL_OWNER_MNEMONIC does not match the policy owner_pkh");
  }
  if (walletUtxos.length === 0) fail("no wallet-funds UTXO to recover");
  const ownerUtxos = await fetchUtxos(provider, owner.address);
  const collateralUtxo = pickUtxo(ownerUtxos, 5_000_000n, "collateral");
  const blueprint = loadBlueprint(blueprintPath(args));
  const { txHex, recoveredLovelace } = await buildRecoverTx(
    {
      config,
      blueprint,
      policy,
      walletUtxos,
      collateralUtxo,
      ownerUtxos,
      ownerAddress: owner.address,
    },
    { fetcher: provider },
  );
  await previewAndSubmit(
    owner,
    provider,
    txHex,
    [`recover ${recoveredLovelace} lovelace across ${walletUtxos.length} UTXO(s) to owner ${owner.address}`],
    hasFlag(args, "--yes"),
  );
}

async function main(): Promise<void> {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(HELP);
    return;
  }
  switch (`${cmd} ${sub ?? ""}`.trim()) {
    case "init":
      await cmdInit(rest);
      return;
    case "wallet status":
      await cmdWalletStatus();
      return;
    case "wallet create":
      await cmdWalletCreate(rest);
      return;
    case "agent spend":
      await cmdAgentSpend(rest);
      return;
    case "policy show":
      await cmdPolicyShow();
      return;
    case "policy update":
      await cmdPolicyUpdate(rest);
      return;
    case "history":
      cmdHistory();
      return;
    case "freeze":
      await cmdFreeze(rest, "freeze");
      return;
    case "unfreeze":
      await cmdFreeze(rest, "unfreeze");
      return;
    case "recover":
      await cmdRecover(rest);
      return;
    default:
      console.error(HELP);
      fail(`unknown command: ${[cmd, sub].filter(Boolean).join(" ")}`);
  }
}

main().catch((e: Error) => fail(e.message));
