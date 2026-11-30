/**
 * Sentinel Wallet — datum encode / decode (MeshJS 1.9.2, verified by round-trip probe).
 *
 * Encoding (Aiken Constr layout, see research/onchain-design.md):
 * - PolicyDatum        = Constr 0, 10 fields in declaration order
 * - WalletFunds datum  = Constr 0, [ownerPkh]
 * - SpendState datum   = Constr 1, [ownerPkh, lastSpendMs, windowStartMs, windowSpend, nonce, frozen]
 * - Bool               = Constr 0 [] (False) / Constr 1 [] (True) — never a raw JS boolean
 *   (raw booleans break Mesh serializeData; verified 2026-11-30).
 *
 * Decoding: Mesh deserializeDatum(cbor) returns
 * { constructor: bigint, fields: [{bytes}|{int: bigint}|{list}|{constructor, fields}] }.
 */
import { deserializeDatum, mConStr, mConStr0, mConStr1, serializeData } from "@meshsdk/core";
import type { Data } from "@meshsdk/common";
import {
  CURRENT_POLICY_VERSION,
  REDEEMER_CONSTR_INDEX,
  type PolicyDatum,
  type SentinelDatum,
  type SentinelRedeemer,
  type SpendState,
} from "./types.js";

export class DatumError extends Error {}

type RawField =
  | { bytes: string }
  | { int: bigint }
  | { list: RawField[] }
  | { constructor: bigint; fields: RawField[] };

interface RawConstr {
  constructor: bigint;
  fields: RawField[];
}

function isRawConstr(v: unknown): v is RawConstr {
  return (
    typeof v === "object" &&
    v !== null &&
    "constructor" in v &&
    "fields" in v &&
    Array.isArray((v as RawConstr).fields)
  );
}

function asBytes(f: RawField, what: string): string {
  if ("bytes" in f) return f.bytes.toLowerCase();
  throw new DatumError(`datum field ${what}: expected bytes, got ${JSON.stringify(f)}`);
}

function asInt(f: RawField, what: string): bigint {
  if ("int" in f) return f.int;
  throw new DatumError(`datum field ${what}: expected int, got ${JSON.stringify(f)}`);
}

function asIntNumber(f: RawField, what: string): number {
  const v = asInt(f, what);
  if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new DatumError(`datum field ${what}: int ${v} exceeds safe JS range`);
  }
  return Number(v);
}

function asBytesList(f: RawField, what: string): string[] {
  if (!("list" in f)) {
    throw new DatumError(`datum field ${what}: expected list, got ${JSON.stringify(f)}`);
  }
  return f.list.map((x, i) => asBytes(x, `${what}[${i}]`));
}

function asBool(f: RawField, what: string): boolean {
  if (!isRawConstr(f) || f.fields.length !== 0) {
    throw new DatumError(`datum field ${what}: expected Bool constr, got ${JSON.stringify(f)}`);
  }
  if (f.constructor === 0n) return false;
  if (f.constructor === 1n) return true;
  throw new DatumError(`datum field ${what}: invalid Bool constructor ${f.constructor}`);
}

function parseConstr(cbor: string, what: string): RawConstr {
  let raw: unknown;
  try {
    raw = deserializeDatum(cbor) as unknown;
  } catch (e) {
    throw new DatumError(`${what}: datum CBOR does not decode: ${(e as Error).message}`);
  }
  if (!isRawConstr(raw)) {
    throw new DatumError(`${what}: decoded datum is not a Constr: ${JSON.stringify(raw)}`);
  }
  return raw;
}

function boolData(v: boolean): Data {
  return v ? mConStr1([]) : mConStr0([]);
}

/** Encode a PolicyDatum to Mesh Data (for tx building). */
export function encodePolicyDatum(p: PolicyDatum): Data {
  return mConStr0([
    p.ownerPkh,
    p.agentPkh,
    p.maxTxLovelace,
    p.maxWindowSpending,
    p.allowedDestinations,
    p.allowedAssetPolicies,
    p.agentExpiryMs,
    p.cooldownMs,
    p.windowMs,
    p.policyVersion,
  ]);
}

/** Encode a PolicyDatum to CBOR hex (inline datum). */
export function policyDatumToCbor(p: PolicyDatum): string {
  return serializeData(encodePolicyDatum(p), "Mesh");
}

/** Decode a PolicyDatum from inline-datum CBOR hex. Throws DatumError on malformed input. */
export function decodePolicyDatum(cbor: string): PolicyDatum {
  const raw = parseConstr(cbor, "PolicyDatum");
  if (raw.constructor !== 0n) {
    throw new DatumError(`PolicyDatum: expected constructor 0, got ${raw.constructor}`);
  }
  if (raw.fields.length !== 10) {
    throw new DatumError(`PolicyDatum: expected 10 fields, got ${raw.fields.length}`);
  }
  const [owner, agent, maxTx, maxWindow, dests, assetPols, expiry, cooldown, windowMs, version] =
    raw.fields;
  return {
    ownerPkh: asBytes(owner, "owner_pkh"),
    agentPkh: asBytes(agent, "agent_pkh"),
    maxTxLovelace: asInt(maxTx, "max_tx_lovelace"),
    maxWindowSpending: asInt(maxWindow, "max_window_spending"),
    allowedDestinations: asBytesList(dests, "allowed_destinations"),
    allowedAssetPolicies: asBytesList(assetPols, "allowed_asset_policies"),
    agentExpiryMs: asIntNumber(expiry, "agent_expiry_ms"),
    cooldownMs: asIntNumber(cooldown, "cooldown_ms"),
    windowMs: asIntNumber(windowMs, "window_ms"),
    policyVersion: asIntNumber(version, "policy_version"),
  };
}

/** Encode a SentinelDatum (wallet funds or spend state) to Mesh Data. */
export function encodeSentinelDatum(d: SentinelDatum): Data {
  if (d.kind === "WalletFunds") return mConStr0([d.ownerPkh]);
  const s = d.state;
  return mConStr1([
    s.ownerPkh,
    s.lastSpendMs,
    s.windowStartMs,
    s.windowSpend,
    s.nonce,
    boolData(s.frozen),
  ]);
}

export function sentinelDatumToCbor(d: SentinelDatum): string {
  return serializeData(encodeSentinelDatum(d), "Mesh");
}

/** Decode a SentinelDatum from inline-datum CBOR hex. Throws DatumError on malformed input. */
export function decodeSentinelDatum(cbor: string): SentinelDatum {
  const raw = parseConstr(cbor, "SentinelDatum");
  if (raw.constructor === 0n) {
    if (raw.fields.length !== 1) {
      throw new DatumError(`WalletFunds: expected 1 field, got ${raw.fields.length}`);
    }
    return { kind: "WalletFunds", ownerPkh: asBytes(raw.fields[0], "owner_pkh") };
  }
  if (raw.constructor === 1n) {
    if (raw.fields.length !== 6) {
      throw new DatumError(`SpendState: expected 6 fields, got ${raw.fields.length}`);
    }
    const [owner, lastSpend, windowStart, windowSpend, nonce, frozen] = raw.fields;
    return {
      kind: "SpendState",
      state: {
        ownerPkh: asBytes(owner, "owner_pkh"),
        lastSpendMs: asIntNumber(lastSpend, "last_spend_ms"),
        windowStartMs: asIntNumber(windowStart, "window_start_ms"),
        windowSpend: asInt(windowSpend, "window_spend"),
        nonce: asIntNumber(nonce, "nonce"),
        frozen: asBool(frozen, "frozen"),
      },
    };
  }
  throw new DatumError(`SentinelDatum: unknown constructor ${raw.constructor}`);
}

/** Encode a redeemer to Mesh Data (Constr N, no fields). */
export function encodeRedeemer(r: SentinelRedeemer): Data {
  return mConStr(REDEEMER_CONSTR_INDEX[r], []);
}


export function validatePolicyDatum(p: PolicyDatum): string[] {
  const problems: string[] = [];
  const hex56 = /^[0-9a-f]{56}$/;
  if (!hex56.test(p.ownerPkh)) problems.push("owner_pkh is not a 28-byte hex hash");
  if (!hex56.test(p.agentPkh)) problems.push("agent_pkh is not a 28-byte hex hash");
  if (p.ownerPkh === p.agentPkh) problems.push("owner and agent keys must differ");
  if (p.maxTxLovelace <= 0n) problems.push("max_tx_lovelace must be positive");
  if (p.maxWindowSpending < p.maxTxLovelace) {
    problems.push("max_window_spending must be at least max_tx_lovelace");
  }
  if (p.allowedDestinations.length === 0) problems.push("allowed_destinations must not be empty");
  for (const d of p.allowedDestinations) {
    if (!hex56.test(d)) problems.push(`allowed destination ${d} is not a 28-byte hex hash`);
  }
  if (p.cooldownMs < 0) problems.push("cooldown_ms must not be negative");
  if (p.windowMs <= 0) problems.push("window_ms must be positive");
  if (p.agentExpiryMs <= 0) problems.push("agent_expiry_ms must be positive");
  if (p.policyVersion !== CURRENT_POLICY_VERSION) {
    problems.push(`policy_version must be ${CURRENT_POLICY_VERSION}, got ${p.policyVersion}`);
  }
  return problems;
}
