/**
 * Sentinel Wallet — core types.
 *
 * All lovelace amounts are bigint (on-chain Int). All times are POSIX
 * milliseconds — there are no slots on-chain (see research/aiken-research.md §4.3).
 * Hex strings are lowercase, no 0x prefix. PKHs are 28-byte blake2b-224 hex (56 chars).
 */

export interface PolicyDatum {
  ownerPkh: string;
  agentPkh: string;
  /** Max lovelace the agent may pay to external destinations in one tx. */
  maxTxLovelace: bigint;
  /** Max cumulative lovelace in one spending window. */
  maxWindowSpending: bigint;
  /** Payment-key hashes the agent may pay (v1: VKH only, no script addresses). */
  allowedDestinations: string[];
  /** Native-asset policy ids allowed to leave the wallet (v1: [] = ADA-only). */
  allowedAssetPolicies: string[];
  /** POSIX ms after which the agent key is dead. */
  agentExpiryMs: number;
  /** Min POSIX ms between agent spends. */
  cooldownMs: number;
  /** Spending-window length in ms (e.g. 432_000_000 = 5 days). */
  windowMs: number;
  /** Must be 1. */
  policyVersion: number;
}

export const CURRENT_POLICY_VERSION = 1;

export interface SpendState {
  ownerPkh: string;
  /** POSIX ms of the last agent spend (0 = never). */
  lastSpendMs: number;
  /** POSIX ms anchoring the current spending window. */
  windowStartMs: number;
  /** Cumulative lovelace spent in the current window. */
  windowSpend: bigint;
  /** Increments by 1 on every state transition; replays reuse an old nonce. */
  nonce: number;
  frozen: boolean;
}

export type SentinelDatum =
  | { kind: "WalletFunds"; ownerPkh: string }
  | { kind: "SpendState"; state: SpendState };

export type SentinelRedeemer =
  | "AgentSpend"
  | "OwnerFreeze"
  | "OwnerUnfreeze"
  | "OwnerRecover";

export const REDEEMER_CONSTR_INDEX: Record<SentinelRedeemer, number> = {
  AgentSpend: 0,
  OwnerFreeze: 1,
  OwnerUnfreeze: 2,
  OwnerRecover: 3,
};

/** One external payment inside a proposed agent transaction. */
export interface ExternalPayment {
  /** Recipient payment-key hash (hex). Script recipients are rejected in v1. */
  recipientPkh: string;
  lovelace: bigint;
  /** Non-ADA assets in this output; empty = ADA-only. */
  assets: Array<{ policyId: string; assetName: string; quantity: bigint }>;
}

/** The SDK-side view of an agent-proposed spend, before chain submission. */
export interface SpendProposal {
  payments: ExternalPayment[];
  /** Key hashes that signed / will sign the tx (ledger `extra_signatories`). */
  signers: string[];
  /** Validity interval lower bound (POSIX ms). Null = unbounded below. */
  validityLowerMs: number | null;
  /** Validity interval upper bound (POSIX ms). Null = unbounded above. */
  validityUpperMs: number | null;
  /** True when the tx mints or burns any asset. */
  mintsAssets: boolean;
  /** The tx consumes the current SpendState UTXO. */
  consumesState: boolean;
  /** The tx recreates the SpendState UTXO at the sentinel address. */
  recreatesState: boolean;
  /** Expected next-state nonce the tx carries (must be state.nonce + 1). */
  nextNonce: number | null;
}

export interface InspectionResult {
  valid: boolean;
  /** Machine-readable rejection reasons; empty when valid. */
  reasons: string[];
  /** Lovelace leaving the wallet in this tx (sum of external payments). */
  spendThisTx: bigint;
  /** The state the tx must recreate, when the proposal is otherwise valid. */
  nextState: SpendState | null;
}

export interface SentinelConfig {
  network: "Preprod" | "Preview" | "Mainnet";
  /** Bech32 address of the sentinel script (wallet + state UTXOs live here). */
  sentinelAddress: string;
  /** Bech32 address holding the Policy UTXO (owner payment address). */
  policyAddress: string;
  /** Policy NFT: `${policyId}.${assetNameHex}`. */
  policyNft: { policyId: string; assetNameHex: string };
  /** Plutus V3 compiled script CBOR (hex) for the sentinel validator. */
  sentinelScriptCbor?: string;
  /** Plutus V3 compiled mint-policy CBOR (hex) for the policy NFT. */
  policyMintScriptCbor?: string;
}
