/**
 * Sentinel Wallet — monitor.
 *
 * Lightweight, local, honest about its visibility:
 * - SDK rejections are observed directly (the SDK refused to build/submit).
 * - On-chain rejections are observed ONLY when a submitted tx comes back
 *   failed from the submitter/evaluator — the monitor never claims to see
 *   every rejected on-chain tx (that needs a chain indexer, which v1 does not run).
 * - Spending per window, policy version, wallet status, agent expiry and
 *   state-UTXO changes are tracked from events the SDK/CLI reports.
 *
 * Events are structured JSONL (one object per line) plus an in-memory ring
 * buffer for queries. No network, no private keys, no secrets in events.
 */

export type SentinelEventKind =
  | "spend_accepted_sdk" // SDK inspection passed; tx built (not yet confirmed)
  | "spend_submitted" // tx hash returned by the submitter
  | "spend_confirmed" // tx confirmed on-chain (observed via provider)
  | "spend_rejected_sdk" // SDK inspection refused the proposal
  | "spend_rejected_chain" // submitted tx failed on-chain evaluation/submission
  | "tx_submitted" // a non-spend tx hash returned by the submitter
  | "tx_confirmed" // a non-spend tx confirmed on-chain
  | "tx_rejected_chain" // a non-spend tx failed on-chain evaluation/submission
  | "policy_updated"
  | "agent_registered"
  | "agent_rotated"
  | "agent_revoked"
  | "wallet_frozen"
  | "wallet_unfrozen"
  | "wallet_recovered"
  | "state_changed";

export interface SentinelEvent {
  kind: SentinelEventKind;
  /** ISO-8601 timestamp of observation (not chain time). */
  observedAt: string;
  /** Tx hash when the event concerns a transaction; never a secret. */
  txHash?: string;
  /** Lovelace spent (spend events only). Serialised as a decimal string. */
  lovelace?: string;
  /** Human/machine rejection reasons (rejection events only). */
  reasons?: string[];
  /** Free-form, non-sensitive detail (policy version, nonce, window spend…). */
  detail?: Record<string, string | number | boolean>;
}

export interface MonitorSnapshot {
  eventsSeen: number;
  spendsAcceptedSdk: number;
  spendsSubmitted: number;
  spendsConfirmed: number;
  spendsRejectedSdk: number;
  spendsRejectedChain: number;
  /** Non-spend tx lifecycle (wallet create, policy update, freeze, recover). */
  txsSubmitted: number;
  txsConfirmed: number;
  txsRejectedChain: number;
  /** Lovelace confirmed spent in the current window (per reported events). */
  confirmedWindowSpendLovelace: string;
  lastSpendAt: string | null;
  lastStateNonce: number | null;
  frozen: boolean | null;
  policyVersion: number | null;
  agentExpiryMs: number | null;
}

export class SentinelMonitor {
  private events: SentinelEvent[] = [];
  private confirmedSpends: Array<{ atMs: number; lovelace: bigint }> = [];
  private lastStateNonce: number | null = null;
  private frozen: boolean | null = null;
  private policyVersion: number | null = null;
  private agentExpiryMs: number | null = null;
  private lastSpendAt: string | null = null;
  private readonly maxEvents: number;

  constructor(maxEvents = 10_000) {
    this.maxEvents = maxEvents;
  }

  /** Record an event. Returns the stored event (with observedAt filled in). */
  record(partial: Omit<SentinelEvent, "observedAt"> & { observedAt?: string }): SentinelEvent {
    const event: SentinelEvent = {
      observedAt: partial.observedAt ?? new Date().toISOString(),
      ...partial,
    };
    this.events.push(event);
    if (this.events.length > this.maxEvents) this.events.shift();
    this.apply(event);
    return event;
  }

  private apply(e: SentinelEvent): void {
    switch (e.kind) {
      case "spend_confirmed": {
        this.lastSpendAt = e.observedAt;
        if (e.lovelace !== undefined) {
          this.confirmedSpends.push({ atMs: Date.parse(e.observedAt), lovelace: BigInt(e.lovelace) });
        }
        break;
      }
      case "wallet_frozen":
        this.frozen = true;
        break;
      case "wallet_unfrozen":
        this.frozen = false;
        break;
      case "policy_updated":
        if (typeof e.detail?.policyVersion === "number") this.policyVersion = e.detail.policyVersion;
        if (typeof e.detail?.agentExpiryMs === "number") this.agentExpiryMs = e.detail.agentExpiryMs;
        break;
      case "state_changed":
        if (typeof e.detail?.nonce === "number") this.lastStateNonce = e.detail.nonce;
        if (typeof e.detail?.frozen === "boolean") this.frozen = e.detail.frozen;
        break;
      default:
        break;
    }
  }

  eventsOf(kind: SentinelEventKind): SentinelEvent[] {
    return this.events.filter((e) => e.kind === kind);
  }

  /** All events as JSONL (one JSON object per line). */
  toJsonl(): string {
    return this.events.map((e) => JSON.stringify(e)).join("\n") + (this.events.length ? "\n" : "");
  }

  snapshot(): MonitorSnapshot {
    const count = (k: SentinelEventKind) => this.eventsOf(k).length;
    return {
      eventsSeen: this.events.length,
      spendsAcceptedSdk: count("spend_accepted_sdk"),
      spendsSubmitted: count("spend_submitted"),
      spendsConfirmed: count("spend_confirmed"),
      spendsRejectedSdk: count("spend_rejected_sdk"),
      spendsRejectedChain: count("spend_rejected_chain"),
      txsSubmitted: count("tx_submitted"),
      txsConfirmed: count("tx_confirmed"),
      txsRejectedChain: count("tx_rejected_chain"),
      confirmedWindowSpendLovelace: this.confirmedSpends
        .reduce((acc, s) => acc + s.lovelace, 0n)
        .toString(),
      lastSpendAt: this.lastSpendAt,
      lastStateNonce: this.lastStateNonce,
      frozen: this.frozen,
      policyVersion: this.policyVersion,
      agentExpiryMs: this.agentExpiryMs,
    };
  }

  /**
   * Agent-expiry warning: true when the agent key expires within `warnWithinMs`
   * of `nowMs`. Returns false when expiry is unknown (never warn on missing data).
   */
  agentExpiryWarning(nowMs: number, warnWithinMs = 24 * 3600 * 1000): boolean {
    if (this.agentExpiryMs === null) return false;
    return this.agentExpiryMs - nowMs <= warnWithinMs;
  }
}
