/**
 * Sentinel Wallet — generic agent-framework adapter interface.
 *
 * Sentinel is framework-agnostic: Hermes, OpenClaw, ClawRouter, or a custom
 * agent integrate by implementing this interface. The interface carries
 * NO dependency on any framework — it is a plain TypeScript contract the
 * SDK calls, and the framework's own code adapts to it.
 *
 * Flow:
 * 1. The framework proposes a spend via `proposeSpend` (destination + amount).
 * 2. Sentinel inspects it (SDK `inspectAgentSpend`); on rejection the
 *    framework gets a structured `SpendRejection` — it must surface the
 *    reasons to its operator, never silently retry with different terms.
 * 3. On acceptance the framework signs with the agent hot key via `signTx`
 *    and Sentinel submits. The framework never sees the owner cold key.
 */
import type { ExternalPayment, InspectionResult, PolicyDatum, SpendState } from "@sentinel-wallet/sdk";

export interface SpendRequest {
  payments: ExternalPayment[];
  /** Optional memo for the framework's own audit log (never put on-chain in v1). */
  memo?: string;
}

export interface SpendRejection {
  rejected: true;
  /** Where the rejection happened: SDK inspection vs on-chain validation. */
  stage: "sdk" | "chain";
  reasons: string[];
  inspection: InspectionResult | null;
}

export interface SpendAcceptance {
  rejected: false;
  /** Unsigned tx CBOR (hex) ready for the agent hot key to sign. */
  unsignedTxCbor: string;
  inspection: InspectionResult;
  /** The state the tx recreates — the framework may display it, not alter it. */
  nextState: SpendState;
}

export type SpendOutcome = SpendRejection | SpendAcceptance;

export interface AgentFrameworkAdapter {
  /** Framework name for logs, e.g. "openclaw", "hermes", "custom". */
  readonly framework: string;
  /** Agent payment-key hash this adapter signs with. */
  readonly agentPkh: string;

  /**
   * Propose a spend. Sentinel inspects it against the live policy + state
   * and either returns an unsigned tx or a structured rejection.
   * Implementations MUST NOT silently rewrite the request to make it pass
   * (no amount trimming, no destination substitution).
   */
  proposeSpend(
    request: SpendRequest,
    policy: PolicyDatum,
    state: SpendState,
  ): Promise<SpendOutcome>;

  /** Sign an unsigned tx with the agent hot key. Never the owner key. */
  signTx(unsignedTxCbor: string): Promise<string>;

  /** Optional hook: called with every rejection so the framework can log/alert. */
  onRejection?(rejection: SpendRejection, request: SpendRequest): void;
}

/** Minimal in-process adapter used by the demo + tests (signing is stubbed by the caller). */
export function isSpendAcceptance(o: SpendOutcome): o is SpendAcceptance {
  return !o.rejected;
}
