/**
 * Sentinel SDK — transaction building (MeshJS 1.9.2, classic MeshTxBuilder).
 *
 * IMPORTANT API NOTE: MeshTxBuilder is marked @deprecated in MeshJS 1.9.2
 * ("new code uses TxBuilder and its parts"). It is still exported and
 * fully functional in 1.9.2, and every call used here was verified verbatim
 * against the installed .d.ts. A migration to the parts-based TxBuilder is
 * a post-hackathon task; the validator (the security boundary) does not
 * depend on which builder assembles the transaction.
 *
 * Cross-toolchain verification (2026-11-30): Mesh
 * `applyParamsToScript(raw, [policyIdHex, nameHex], "Mesh")` produces the
 * byte-identical script address as `aiken blueprint apply` with the same
 * CBOR parameters (test policy id "aa"*28, name "SENTINEL").
 *
 * Fee model: the AGENT (spend) or OWNER (admin) pays fees + collateral
 * from their own UTXOs. Wallet funds never pay fees — the change output
 * back to the sentinel address is an exact `walletInput - payments`, which
 * is why it can carry the WalletFunds inline datum (Mesh auto-change
 * cannot carry a datum, and a datum-less change output at the script
 * address would brick those funds).
 *
 * Validity: Mesh `invalidBefore`/`invalidHereafter` take SLOT numbers.
 * Slots come from Mesh's own `SLOT_CONFIG_NETWORK` via
 * `unixTimeToEnclosingSlot` — never from a hand-rolled constant.
 *
 * Slot-start rule (found live on Preprod 2026-11-30): the ledger converts
 * the tx's `invalidBefore` slot back to POSIX ms as the START of that slot,
 * and the validator requires the new state's `last_spend_ms` to EQUAL that
 * lower bound exactly. A raw `Date.now()` is up to 999 ms after the slot
 * start, so `buildAgentSpendTx` uses the slot-start time — not the raw ms —
 * as the spend instant for the inspection and the next state. (The upper
 * bound needs no such treatment: the ledger's upper bound is at or before
 * the requested ms, so the SDK's expiry check stays conservative.)
 */
import { readFileSync } from "node:fs";
import {
  MeshTxBuilder,
  SLOT_CONFIG_NETWORK,
  applyParamsToScript,
  mConStr0,
  mConStr1,
  mConStr2,
  mConStr3,
  resolvePlutusScriptAddress,
  resolveScriptHash,
  unixTimeToEnclosingSlot,
} from "@meshsdk/core";
import type { IFetcher, UTxO } from "@meshsdk/core";
import { encodePolicyDatum, encodeSentinelDatum } from "./datum.js";
import { inspectAgentSpend, inspectOwnerAction } from "./validate.js";
import type { ExternalPayment, PolicyDatum, SentinelConfig, SpendState } from "./types.js";

/** Redeemer execution-unit budget per script run (offline build only). */
export const AGENT_SPEND_EX_UNITS = { mem: 800_000, steps: 250_000_000 };
export const ADMIN_EX_UNITS = { mem: 200_000, steps: 60_000_000 };
export const MINT_EX_UNITS = { mem: 200_000, steps: 60_000_000 };

/** Conservative min-ADA for datum-carrying UTXOs (state / policy). */
export const STATE_UTXO_LOVELACE = 2_000_000n;
export const POLICY_UTXO_LOVELACE = 2_000_000n;

export const SENTINEL_TOKEN_NAME = "SENTINEL";
export const SENTINEL_TOKEN_NAME_HEX = "53454e54494e454c";

/** State NFT ("STATE"): one-shot minted with the Policy NFT at setup. */
export const STATE_TOKEN_NAME = "STATE";
export const STATE_TOKEN_NAME_HEX = "5354415445";

export interface Blueprint {
  spendCbor: string;
  mintCbor: string;
}

/** Load the compiled validators from a CIP-57 blueprint (plutus.json). */
export function loadBlueprint(path: string): Blueprint {
  const raw = JSON.parse(readFileSync(path, "utf8")) as {
    validators: Array<{ title: string; compiledCode: string }>;
  };
  const spend = raw.validators.find((v) => v.title === "sentinel.sentinel.spend");
  const mint = raw.validators.find((v) => v.title === "policy_mint.policy_mint.mint");
  if (!spend || !mint) {
    throw new Error(`blueprint ${path} is missing sentinel spend or policy_mint validators`);
  }
  return { spendCbor: spend.compiledCode, mintCbor: mint.compiledCode };
}

/**
 * Parameterise the sentinel spend validator with the Policy NFT identity
 * and return its script CBOR + Preprod address.
 * Verified byte-identical to `aiken blueprint apply` (see module header).
 */
export function sentinelScript(
  blueprint: Blueprint,
  policyId: string,
  assetNameHex: string,
): { scriptCbor: string; address: string } {
  const scriptCbor = applyParamsToScript(blueprint.spendCbor, [policyId, assetNameHex], "Mesh");
  const address = resolvePlutusScriptAddress({ code: scriptCbor, version: "V3" }, 0);
  return { scriptCbor, address };
}

/**
 * Parameterise the policy-mint policy with its seed UTXO and return its
 * script CBOR + policy id (the script hash, which is the mint policy id).
 *
 * VERIFIED 2026-11-30 (cross-toolchain hash analysis):
 * - Ledger Plutus V3 script hash = blake2b-224(0x03 || single-wrapped code).
 *   Proven against aiken: blake2b-224(0x03 || aiken applied code) equals the
 *   blueprint hash for both validators, applied and unapplied.
 * - Mesh `resolveScriptHash` unwraps one CBOR layer then hashes 0x03 + the
 *   rest, so calling it on Mesh's `applyParamsToScript` output (double
 *   wrapped) yields the hash of the single-wrapped script — the ledger id.
 * - Mesh and Aiken derive DIFFERENT policy ids for the same seed
 *   (v3 measurement, test seed: Mesh 30dd58c8…, Aiken e91bbd49…).
 *   Cause: Mesh encodes the constructor param with an indefinite-length
 *   array (extra `ff` byte); Aiken uses definite length. Both decode to
 *   the same OutputReference and evaluate identically — the policy id
 *   simply follows whichever script bytes are submitted. The SDK always
 *   uses ITS OWN derived id (the script it submits), never Aiken's.
 *   Final proof is Preprod: read the policy id back from the chain
 *   after the mint lands.
 */
export function policyMintScript(
  blueprint: Blueprint,
  seedTxHash: string,
  seedTxIndex: number,
): { scriptCbor: string; policyId: string } {
  // Seed is an OutputReference: Constr 0 [txHash bytes, output index int].
  const seed = mConStr0([seedTxHash, seedTxIndex]);
  const scriptCbor = applyParamsToScript(blueprint.mintCbor, [seed], "Mesh");
  const policyId = resolveScriptHash(scriptCbor, "V3");
  return { scriptCbor, policyId };
}

export interface ResolvedPayment {
  address: string;
  recipientPkh: string;
  lovelace: bigint;
  assets?: Array<{ unit: string; quantity: string }>;
}

export interface ChainRefs {
  /** The wallet-funds UTXO being spent (must carry a WalletFunds datum). */
  walletUtxo: UTxO;
  /** The current spending-state UTXO (consumed + recreated). */
  stateUtxo: UTxO;
  /** The Policy UTXO (read-only reference input; never consumed). */
  policyUtxo: UTxO;
  /** A key-locked UTXO of the fee payer, used as collateral. */
  collateralUtxo: UTxO;
  /** Extra key-locked UTXOs of the fee payer (fee + change source). */
  payerUtxos: UTxO[];
}

export interface AgentSpendTxInput {
  config: SentinelConfig;
  blueprint: Blueprint;
  policy: PolicyDatum;
  state: SpendState;
  refs: ChainRefs;
  payments: ResolvedPayment[];
  /** Bech32 address of the agent (fee payer + change). */
  agentAddress: string;
  /** Validity window in POSIX ms (already validated against policy). */
  validityLowerMs: number;
  validityUpperMs: number;
}

/** Mesh names networks lowercase ("preprod"); the SDK uses "Preprod". */
function toMeshNetwork(network: "Preprod" | "Preview" | "Mainnet"): "preprod" | "preview" | "mainnet" {
  return network === "Preprod" ? "preprod" : network === "Preview" ? "preview" : "mainnet";
}

function slotOf(ms: number, network: "Preprod" | "Preview" | "Mainnet"): number {
  return unixTimeToEnclosingSlot(ms, SLOT_CONFIG_NETWORK[toMeshNetwork(network)]);
}

/** POSIX ms of the START of the slot enclosing `ms` (inverse of `slotOf`). */
function slotStartMsOf(ms: number, network: "Preprod" | "Preview" | "Mainnet"): number {
  const cfg = SLOT_CONFIG_NETWORK[toMeshNetwork(network)];
  const slot = unixTimeToEnclosingSlot(ms, cfg);
  return cfg.zeroTime + (slot - cfg.zeroSlot) * cfg.slotLength;
}

function newBuilder(config: SentinelConfig, fetcher?: IFetcher): MeshTxBuilder {
  return new MeshTxBuilder({ fetcher, network: toMeshNetwork(config.network), verbose: false });
}

function utxoToInput(
  utxo: UTxO,
): [string, number, Array<{ unit: string; quantity: string }>, string] {
  return [utxo.input.txHash, utxo.input.outputIndex, utxo.output.amount, utxo.output.address];
}

function lovelaceOf(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : 0n;
}

/**
 * Non-lovelace assets of a UTXO, in Mesh amount-entry form.
 * The wallet is ADA-only by construction, but tokens can arrive at the
 * script address by accident; the SDK must carry them through the
 * change/recovery outputs instead of dropping them — the validator now
 * enforces this (adversarial review 2026-11-30).
 */
function nonLovelaceAssets(utxo: UTxO): Array<{ unit: string; quantity: string }> {
  return utxo.output.amount
    .filter((a) => a.unit !== "lovelace")
    .map((a) => ({ unit: a.unit, quantity: a.quantity }));
}

/** Non-lovelace assets summed across UTXOs (same unit merged). */
function sumNonLovelaceAssets(utxos: UTxO[]): Array<{ unit: string; quantity: string }> {
  const totals = new Map<string, bigint>();
  for (const u of utxos) {
    for (const a of nonLovelaceAssets(u)) {
      totals.set(a.unit, (totals.get(a.unit) ?? 0n) + BigInt(a.quantity));
    }
  }
  return [...totals.entries()].map(([unit, q]) => ({ unit, quantity: q.toString() }));
}

function toExternalPayment(p: ResolvedPayment): ExternalPayment {
  return {
    recipientPkh: p.recipientPkh,
    lovelace: p.lovelace,
    assets: (p.assets ?? []).map((a) => ({
      policyId: a.unit.slice(0, 56),
      assetName: a.unit.slice(56),
      quantity: BigInt(a.quantity),
    })),
  };
}

/**
 * Build an agent-spend transaction (unsigned CBOR hex).
 *
 * 1. Runs the SDK inspection first — an invalid proposal throws here,
 *    before any builder call (defence in depth; the validator re-checks).
 * 2. Wallet change goes back to the sentinel address with an inline
 *    WalletFunds datum, exact amount (fees are paid by the agent).
 * 3. State is consumed + recreated with the computed next state.
 * 4. Policy UTXO is a read-only reference input.
 *
 * Pass `offline=true` for `completeSync()` (no provider, declared exUnits
 * only — for tests/dry-runs). Live builds use `complete()` with a fetcher
 * (protocol params + Scalus evaluation of exUnits).
 */
export async function buildAgentSpendTx(
  input: AgentSpendTxInput,
  opts: { fetcher?: IFetcher; offline?: boolean } = {},
): Promise<{ txHex: string; nextState: SpendState; totalSpend: bigint }> {
  const { config, blueprint, policy, state, refs, payments, agentAddress } = input;
  // Spend instant = start of the enclosing slot (see module header). The
  // validator requires new_state.last_spend_ms == the ledger's validity
  // lower bound, which is the slot start — not the raw requested ms.
  const spendMs = slotStartMsOf(input.validityLowerMs, config.network);
  const proposal = {
    payments: payments.map(toExternalPayment),
    signers: [policy.agentPkh],
    validityLowerMs: spendMs,
    validityUpperMs: input.validityUpperMs,
    mintsAssets: false,
    consumesState: true,
    recreatesState: true,
    nextNonce: state.nonce + 1,
  };
  const inspection = inspectAgentSpend(policy, state, proposal);
  if (!inspection.valid || !inspection.nextState) {
    throw new Error(`spend rejected by SDK inspection: ${inspection.reasons.join("; ")}`);
  }
  const nextState = inspection.nextState;
  const totalSpend = inspection.spendThisTx;
  const walletLovelace = lovelaceOf(refs.walletUtxo);
  if (walletLovelace < totalSpend) {
    throw new Error("wallet UTXO holds less lovelace than the proposed spend");
  }
  const changeLovelace = walletLovelace - totalSpend;

  const { scriptCbor, address: sentinelAddress } = sentinelScript(
    blueprint,
    config.policyNft.policyId,
    config.policyNft.assetNameHex,
  );
  if (sentinelAddress !== config.sentinelAddress) {
    throw new Error(
      "sentinel address mismatch: parameterised script does not match config.sentinelAddress — re-run init with the applied address",
    );
  }

  const builder = newBuilder(config, opts.fetcher);
  const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: policy.ownerPkh });
  const stateDatumIn = encodeSentinelDatum({ kind: "SpendState", state });
  const stateDatumOut = encodeSentinelDatum({ kind: "SpendState", state: nextState });

  builder
    .spendingPlutusScriptV3()
    .txIn(...utxoToInput(refs.walletUtxo))
    .txInScript(scriptCbor)
    .txInInlineDatumPresent()
    .txInDatumValue(walletDatum, "Mesh")
    .txInRedeemerValue(mConStr0([]), "Mesh", AGENT_SPEND_EX_UNITS)
    .spendingPlutusScriptV3()
    .txIn(...utxoToInput(refs.stateUtxo))
    .txInScript(scriptCbor)
    .txInInlineDatumPresent()
    .txInDatumValue(stateDatumIn, "Mesh")
    .txInRedeemerValue(mConStr0([]), "Mesh", AGENT_SPEND_EX_UNITS)
    .readOnlyTxInReference(refs.policyUtxo.input.txHash, refs.policyUtxo.input.outputIndex)
    .txInCollateral(...utxoToInput(refs.collateralUtxo))
    .invalidBefore(slotOf(input.validityLowerMs, config.network))
    .invalidHereafter(slotOf(input.validityUpperMs, config.network))
    .requiredSignerHash(policy.agentPkh)
    .selectUtxosFrom(refs.payerUtxos)
    .changeAddress(agentAddress);

  for (const payment of payments) {
    const amount: Array<{ unit: string; quantity: string }> = [
      { unit: "lovelace", quantity: payment.lovelace.toString() },
      ...(payment.assets ?? []),
    ];
    builder.txOut(payment.address, amount);
  }
  // Wallet change back to the sentinel address with the funds datum.
  // Non-ADA assets from the funds UTXO ride along (validator-enforced).
  builder
    .txOut(sentinelAddress, [
      { unit: "lovelace", quantity: changeLovelace.toString() },
      ...nonLovelaceAssets(refs.walletUtxo),
    ])
    .txOutInlineDatumValue(walletDatum, "Mesh");
  // Recreated state: same lovelace as the input state UTXO, plus all of
  // its non-lovelace assets — the State NFT MUST be forwarded, or the
  // validator's state-output NFT check rejects the spend (RT-01 fix).
  builder
    .txOut(sentinelAddress, [
      { unit: "lovelace", quantity: lovelaceOf(refs.stateUtxo).toString() },
      ...nonLovelaceAssets(refs.stateUtxo),
    ])
    .txOutInlineDatumValue(stateDatumOut, "Mesh");

  const txHex = opts.offline ? builder.completeSync() : await builder.complete();
  return { txHex, nextState, totalSpend };
}

export interface AdminTxInput {
  config: SentinelConfig;
  blueprint: Blueprint;
  policy: PolicyDatum;
  state: SpendState;
  stateUtxo: UTxO;
  collateralUtxo: UTxO;
  ownerUtxos: UTxO[];
  ownerAddress: string;
}

/** Build an owner freeze / unfreeze transaction (unsigned CBOR hex). */
export async function buildFreezeTx(
  input: AdminTxInput,
  kind: "freeze" | "unfreeze",
  opts: { fetcher?: IFetcher; offline?: boolean } = {},
): Promise<{ txHex: string; nextState: SpendState }> {
  const { config, blueprint, policy, state } = input;
  const reasons = inspectOwnerAction(policy, state, kind, policy.ownerPkh);
  if (reasons.length > 0) {
    throw new Error(`admin action rejected by SDK inspection: ${reasons.join("; ")}`);
  }
  const nextState: SpendState = {
    ...state,
    frozen: kind === "freeze",
    nonce: state.nonce + 1,
  };
  const { scriptCbor, address: sentinelAddress } = sentinelScript(
    blueprint,
    config.policyNft.policyId,
    config.policyNft.assetNameHex,
  );
  if (sentinelAddress !== config.sentinelAddress) {
    throw new Error("sentinel address mismatch: parameterised script does not match config.sentinelAddress");
  }
  const builder = newBuilder(config, opts.fetcher);
  const stateDatumIn = encodeSentinelDatum({ kind: "SpendState", state });
  const stateDatumOut = encodeSentinelDatum({ kind: "SpendState", state: nextState });
  // Redeemer Constr: OwnerFreeze = 1, OwnerUnfreeze = 2 (no fields).
  const redeemer = kind === "freeze" ? mConStr1([]) : mConStr2([]);
  builder
    .spendingPlutusScriptV3()
    .txIn(...utxoToInput(input.stateUtxo))
    .txInScript(scriptCbor)
    .txInInlineDatumPresent()
    .txInDatumValue(stateDatumIn, "Mesh")
    .txInRedeemerValue(redeemer, "Mesh", ADMIN_EX_UNITS)
    .txInCollateral(...utxoToInput(input.collateralUtxo))
    .requiredSignerHash(policy.ownerPkh)
    .selectUtxosFrom(input.ownerUtxos)
    .changeAddress(input.ownerAddress)
    // Recreated state: same lovelace as the input state UTXO, plus all of
    // its non-lovelace assets — the State NFT MUST be forwarded, or the
    // admin transition's full-value conservation check rejects it (RT-03).
    .txOut(sentinelAddress, [
      { unit: "lovelace", quantity: lovelaceOf(input.stateUtxo).toString() },
      ...nonLovelaceAssets(input.stateUtxo),
    ])
    .txOutInlineDatumValue(stateDatumOut, "Mesh");
  const txHex = opts.offline ? builder.completeSync() : await builder.complete();
  return { txHex, nextState };
}

export interface RecoverTxInput {
  config: SentinelConfig;
  blueprint: Blueprint;
  policy: PolicyDatum;
  walletUtxos: UTxO[];
  collateralUtxo: UTxO;
  ownerUtxos: UTxO[];
  ownerAddress: string;
}

/** Build an owner recovery transaction: all wallet funds to the owner. */
export async function buildRecoverTx(
  input: RecoverTxInput,
  opts: { fetcher?: IFetcher; offline?: boolean } = {},
): Promise<{ txHex: string; recoveredLovelace: bigint }> {
  const { config, blueprint, policy } = input;
  const reasons = inspectOwnerAction(policy, null, "recover", policy.ownerPkh, policy.ownerPkh);
  if (reasons.length > 0) {
    throw new Error(`recovery rejected by SDK inspection: ${reasons.join("; ")}`);
  }
  const recoveredLovelace = input.walletUtxos.reduce((s, u) => s + lovelaceOf(u), 0n);
  const { scriptCbor } = sentinelScript(
    blueprint,
    config.policyNft.policyId,
    config.policyNft.assetNameHex,
  );
  const builder = newBuilder(config, opts.fetcher);
  const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: policy.ownerPkh });
  for (const utxo of input.walletUtxos) {
    builder
      .spendingPlutusScriptV3()
      .txIn(...utxoToInput(utxo))
      .txInScript(scriptCbor)
      .txInInlineDatumPresent()
      .txInDatumValue(walletDatum, "Mesh")
      .txInRedeemerValue(mConStr3([]), "Mesh", ADMIN_EX_UNITS);
  }
  builder
    .txInCollateral(...utxoToInput(input.collateralUtxo))
    .requiredSignerHash(policy.ownerPkh)
    .selectUtxosFrom(input.ownerUtxos)
    .changeAddress(input.ownerAddress)
    .txOut(input.ownerAddress, [
      { unit: "lovelace", quantity: recoveredLovelace.toString() },
      // Any non-ADA assets in the wallet UTXOs return to the owner too.
      ...sumNonLovelaceAssets(input.walletUtxos),
    ]);
  const txHex = opts.offline ? builder.completeSync() : await builder.complete();
  return { txHex, recoveredLovelace };
}

/**
 * Build the setup transaction: mint the Policy NFT + State NFT and create
 * the Policy UTXO + Spending-State UTXO in one transaction.
 *
 * `seedUtxo` is a key-locked UTXO of the owner that the mint policy spends
 * (one-shot binding). `policyUtxoLovelace` / `stateUtxoLovelace` are the
 * min-ADA values for the two new UTXOs (defaults 2 ADA each).
 * Returns the unsigned tx hex and the derived Policy NFT policy id.
 */
export async function buildSetupTx(
  input: {
    config: SentinelConfig;
    blueprint: Blueprint;
    policy: PolicyDatum;
    seedUtxo: UTxO;
    collateralUtxo: UTxO;
    ownerUtxos: UTxO[];
    ownerAddress: string;
    policyUtxoLovelace?: bigint;
    stateUtxoLovelace?: bigint;
  },
  opts: { fetcher?: IFetcher; offline?: boolean } = {},
): Promise<{ txHex: string; policyId: string; sentinelAddress: string }> {
  const { config, blueprint, policy } = input;
  const { scriptCbor: mintScriptCbor, policyId } = policyMintScript(
    blueprint,
    input.seedUtxo.input.txHash,
    input.seedUtxo.input.outputIndex,
  );
  const { scriptCbor: spendScriptCbor, address: sentinelAddress } = sentinelScript(
    blueprint,
    policyId,
    config.policyNft.assetNameHex,
  );
  const policyUtxoLovelace = input.policyUtxoLovelace ?? POLICY_UTXO_LOVELACE;
  const stateUtxoLovelace = input.stateUtxoLovelace ?? STATE_UTXO_LOVELACE;
  const policyDatum = encodePolicyDatum(policy);
  const initialState: SpendState = {
    ownerPkh: policy.ownerPkh,
    lastSpendMs: 0,
    windowStartMs: Date.now(),
    windowSpend: 0n,
    nonce: 0,
    frozen: false,
  };
  const stateDatum = encodeSentinelDatum({ kind: "SpendState", state: initialState });
  const nftUnit = `${policyId}${config.policyNft.assetNameHex}`;
  const stateNftUnit = `${policyId}${STATE_TOKEN_NAME_HEX}`;

  const builder = newBuilder(config, opts.fetcher);
  builder
    // Spend the seed UTXO (one-shot mint binding).
    .txIn(...utxoToInput(input.seedUtxo))
    // Mint exactly 1 Policy NFT + 1 State NFT (redeemer Void = Constr 0 []).
    // The mint policy requires both in one transaction (one-shot dual
    // mint); the State NFT goes to the Spending-State UTXO below.
    // mintPlutusScriptV3() must precede mint() — it marks the mint item
    // Plutus. Mesh queues ONE mint block per asset: each .mint() needs
    // its own .mintingScript() + .mintRedeemerValue() (a second bare
    // .mint() fails with "Missing mint script information").
    .mintPlutusScriptV3()
    .mint("1", policyId, config.policyNft.assetNameHex)
    .mintingScript(mintScriptCbor)
    .mintRedeemerValue(mConStr0([]), "Mesh", MINT_EX_UNITS)
    .mintPlutusScriptV3()
    .mint("1", policyId, STATE_TOKEN_NAME_HEX)
    .mintingScript(mintScriptCbor)
    .mintRedeemerValue(mConStr0([]), "Mesh", MINT_EX_UNITS)
    .txInCollateral(...utxoToInput(input.collateralUtxo))
    .requiredSignerHash(policy.ownerPkh)
    .selectUtxosFrom(input.ownerUtxos)
    .changeAddress(input.ownerAddress)
    // Policy UTXO at the owner address: min-ADA + 1 NFT + inline datum.
    .txOut(input.ownerAddress, [
      { unit: "lovelace", quantity: policyUtxoLovelace.toString() },
      { unit: nftUnit, quantity: "1" },
    ])
    .txOutInlineDatumValue(policyDatum, "Mesh")
    // Spending-state UTXO at the sentinel address: min-ADA + 1 State NFT.
    .txOut(sentinelAddress, [
      { unit: "lovelace", quantity: stateUtxoLovelace.toString() },
      { unit: stateNftUnit, quantity: "1" },
    ])
    .txOutInlineDatumValue(stateDatum, "Mesh");
  const txHex = opts.offline ? builder.completeSync() : await builder.complete();
  return { txHex, policyId, sentinelAddress };
}
