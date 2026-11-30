import type { PolicyDatum, SpendState } from "../src/types.js";

/** 28-byte blake2b-224 hashes as 56-char lowercase hex. */
export const OWNER = "aa".repeat(28);
export const AGENT = "11".repeat(28);
export const DEST = "bb".repeat(28);
export const OTHER = "cc".repeat(28);

export const samplePolicy: PolicyDatum = {
  ownerPkh: OWNER,
  agentPkh: AGENT,
  maxTxLovelace: 5_000_000n,
  maxWindowSpending: 20_000_000n,
  allowedDestinations: [DEST],
  allowedAssetPolicies: [],
  agentExpiryMs: 1_799_999_999_000,
  cooldownMs: 3_600_000,
  windowMs: 432_000_000,
  policyVersion: 1,
};

export const sampleState: SpendState = {
  ownerPkh: OWNER,
  lastSpendMs: 0,
  windowStartMs: 1_764_000_000_000,
  windowSpend: 0n,
  nonce: 0,
  frozen: false,
};
