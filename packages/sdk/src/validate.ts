/**
 * Sentinel Wallet — transaction inspection pipeline (pure, off-chain mirror).
 *
 * This mirrors the on-chain validator rules so the SDK can reject a bad
 * agent proposal BEFORE building/submitting a transaction. It is an
 * optimisation and a UX aid only: the validator is the security boundary.
 * Any disagreement between this file and contracts/validators/sentinel.ak
 * is a bug — the validator wins and the discrepancy must be fixed here.
 */
import { intervalEntirelyBefore, intervalStartsAtOrAfter } from "./time.js";
import type {
  ExternalPayment,
  InspectionResult,
  PolicyDatum,
  SpendProposal,
  SpendState,
} from "./types.js";

/** Sum of lovelace paid to external destinations. */
export function spendOf(payments: ExternalPayment[]): bigint {
  return payments.reduce((acc, p) => acc + p.lovelace, 0n);
}

/**
 * The state the validator will require after this spend, given the spend
 * instant (validity lower bound). Window rolls over when the spend instant
 * is at or past window_start + window_ms; the new window anchors at the
 * spend instant itself (matches the on-chain design).
 */
export function computeNextState(
  policy: PolicyDatum,
  state: SpendState,
  spendThisTx: bigint,
  spendMs: number,
): SpendState {
  const windowEnd = state.windowStartMs + policy.windowMs;
  if (spendMs >= windowEnd) {
    return {
      ownerPkh: state.ownerPkh,
      lastSpendMs: spendMs,
      windowStartMs: spendMs,
      windowSpend: spendThisTx,
      nonce: state.nonce + 1,
      frozen: false,
    };
  }
  return {
    ownerPkh: state.ownerPkh,
    lastSpendMs: spendMs,
    windowStartMs: state.windowStartMs,
    windowSpend: state.windowSpend + spendThisTx,
    nonce: state.nonce + 1,
    frozen: false,
  };
}

/**
 * Inspect an agent-proposed spend against the authenticated policy and
 * current spending state. Returns every violated rule as a reason string.
 * Never throws for a bad proposal — a bad proposal is a `valid: false` result.
 */
export function inspectAgentSpend(
  policy: PolicyDatum,
  state: SpendState,
  proposal: SpendProposal,
): InspectionResult {
  const reasons: string[] = [];
  const spendThisTx = spendOf(proposal.payments);

  if (policy.policyVersion !== 1) reasons.push(`unsupported policy_version ${policy.policyVersion}`);
  if (state.frozen) reasons.push("wallet is frozen");
  if (state.ownerPkh !== policy.ownerPkh) {
    reasons.push("spending state owner does not match policy owner");
  }
  if (!proposal.signers.includes(policy.agentPkh)) {
    reasons.push("agent signature missing: agent_pkh not among transaction signers");
  }
  if (proposal.signers.includes(policy.ownerPkh)) {
    // Not an error by itself (owner may co-sign), but an agent spend must not
    // depend on the owner key — the validator does not require it. No reason added.
  }
  if (!intervalEntirelyBefore(proposal.validityUpperMs, policy.agentExpiryMs)) {
    reasons.push("agent key expired or validity interval unbounded: tx could execute after agent_expiry_ms");
  }
  if (proposal.validityLowerMs === null) {
    reasons.push("validity interval needs a finite lower bound (spend instant is undefined)");
  }
  if (proposal.mintsAssets) reasons.push("agent transactions must not mint or burn assets");
  if (!proposal.consumesState) reasons.push("spend must consume the spending-state UTXO");
  if (!proposal.recreatesState) reasons.push("spend must recreate the spending-state UTXO");
  if (proposal.nextNonce !== null && proposal.nextNonce !== state.nonce + 1) {
    reasons.push(`state nonce must advance ${state.nonce} -> ${state.nonce + 1}, got ${proposal.nextNonce}`);
  }
  if (proposal.nextNonce === null) reasons.push("recreated state UTXO must carry nonce state.nonce + 1");

  if (spendThisTx <= 0n) reasons.push("spend must pay a positive amount to an external destination");
  if (spendThisTx > policy.maxTxLovelace) {
    reasons.push(`spend ${spendThisTx} lovelace exceeds max_tx_lovelace ${policy.maxTxLovelace}`);
  }

  for (const p of proposal.payments) {
    if (!policy.allowedDestinations.includes(p.recipientPkh)) {
      reasons.push(`destination ${p.recipientPkh} is not in allowed_destinations`);
    }
    if (p.lovelace <= 0n) reasons.push(`payment to ${p.recipientPkh} must be positive`);
    for (const a of p.assets) {
      if (!policy.allowedAssetPolicies.includes(a.policyId)) {
        reasons.push(`asset policy ${a.policyId} is not in allowed_asset_policies (ADA-only in v1)`);
      }
      if (a.quantity <= 0n) reasons.push(`asset ${a.policyId} quantity must be positive`);
    }
  }

  // Cooldown + window cap, evaluated at the spend instant when known.
  let nextState: SpendState | null = null;
  if (proposal.validityLowerMs !== null) {
    const spendMs = proposal.validityLowerMs;
    if (state.lastSpendMs !== 0 && !intervalStartsAtOrAfter(spendMs, state.lastSpendMs + policy.cooldownMs)) {
      reasons.push(
        `cooldown violation: last spend ${state.lastSpendMs}, cooldown ${policy.cooldownMs}ms, spend at ${spendMs}`,
      );
    }
    nextState = computeNextState(policy, state, spendThisTx, spendMs);
    if (nextState.windowSpend > policy.maxWindowSpending) {
      reasons.push(
        `window spend ${nextState.windowSpend} lovelace exceeds max_window_spending ${policy.maxWindowSpending}`,
      );
    }
  }

  return { valid: reasons.length === 0, reasons, spendThisTx, nextState: reasons.length === 0 ? nextState : null };
}

/** Owner-side checks for freeze / unfreeze / recovery proposals (pure). */
export function inspectOwnerAction(
  policy: PolicyDatum,
  state: SpendState | null,
  action: "freeze" | "unfreeze" | "recover",
  signerPkh: string,
  recoveryRecipientPkh?: string,
): string[] {
  const reasons: string[] = [];
  if (signerPkh !== policy.ownerPkh) reasons.push("owner signature required for administrative actions");
  if (state !== null && action === "freeze" && state.frozen) reasons.push("wallet is already frozen");
  if (state !== null && action === "unfreeze" && !state.frozen) reasons.push("wallet is not frozen");
  if (action === "recover" && recoveryRecipientPkh !== undefined && recoveryRecipientPkh !== policy.ownerPkh) {
    reasons.push("recovery may only pay the owner");
  }
  return reasons;
}
