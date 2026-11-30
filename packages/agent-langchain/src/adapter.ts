/**
 * Sentinel Wallet — LangChain adapter implementing AgentFrameworkAdapter.
 *
 * The adapter is the framework-facing side of the integration: the LLM
 * (via the sentinel_spend tool) proposes a spend; Sentinel inspects it
 * against the live policy + state and either returns an unsigned tx or a
 * structured rejection. The adapter NEVER rewrites a rejected request —
 * no amount trimming, no destination substitution.
 *
 * Signing uses the AGENT hot key only. The owner cold key never enters
 * this package.
 */
import { awaitTransactionConfirmation, resolvePaymentKeyHash, SLOT_CONFIG_NETWORK } from "@meshsdk/core";
import type { KoiosProvider, MeshWallet, UTxO } from "@meshsdk/core";
import { buildAgentSpendTx, inspectAgentSpend, submitTxWithRetry } from "@sentinel-wallet/sdk";
import type {
  Blueprint,
  PolicyDatum,
  SentinelConfig,
  SpendState,
} from "@sentinel-wallet/sdk";
import type {
  AgentFrameworkAdapter,
  SpendAcceptance,
  SpendOutcome,
  SpendRejection,
  SpendRequest,
} from "@sentinel-wallet/adapters";
import { largestWalletUtxo, readLiveSpendContext } from "./chain.js";

export interface SentinelContext {
  config: SentinelConfig;
  blueprint: Blueprint;
  provider: KoiosProvider;
  agentAddress: string;
  /** Sign an unsigned tx with the agent hot key (partial sign). */
  signWithAgentKey: (unsignedTxHex: string) => Promise<string>;
  /** Submit a signed tx; returns the tx hash. */
  submitTx: (signedTxHex: string) => Promise<string>;
  /** When true, builds use completeSync() and submission is skipped. */
  offline?: boolean;
}

export interface LiveSpendContext {
  policy: PolicyDatum;
  state: SpendState;
  walletUtxo: UTxO;
  stateUtxo: UTxO;
  policyUtxo: UTxO;
}

/** A proposed payment with its bech32 destination (the interface's
 * ExternalPayment carries only the PKH; the tool attaches the address). */
export type ToolPayment = SpendRequest["payments"][number] & { address: string };

export function sdkRejection(reasons: string[], inspection: SpendRejection["inspection"] = null): SpendRejection {
  return { rejected: true, stage: "sdk", reasons, inspection };
}

/**
 * Validity window anchored to the CHAIN TIP, not the wall clock.
 *
 * Found live 2026-11-30: the SDK builds the spend with
 * validityLowerMs = Date.now(), but the ledger only accepts the tx once
 * its current (adopted-tip) slot reaches invalidBefore — and the adopted
 * tip can lag true time by up to a block interval (~20s on Preprod).
 * A wall-clock-anchored tx can therefore be rejected with
 * OutsideValidityIntervalUTxO even though it was built "now".
 * Anchoring the lower bound 30 slots behind the Koios tip guarantees
 * invalidBefore is already in the past at submission. The spend instant
 * (last_spend_ms) follows the same anchor — the SDK derives it from the
 * slot start of validityLowerMs, so validator and SDK stay consistent.
 * Upper bound = lower + 10 min.
 */
export const TIP_ANCHOR_LAG_SLOTS = 30;
export const VALIDITY_WINDOW_MS = 600_000;

export async function tipAnchoredValidityMs(
  network: "Preprod" | "Preview" | "Mainnet" = "Preprod",
): Promise<{ lowerMs: number; upperMs: number }> {
  try {
    const host =
      network === "Preprod"
        ? "https://preprod.koios.rest/api/v1/tip"
        : network === "Preview"
          ? "https://preview.koios.rest/api/v1/tip"
          : "https://api.koios.rest/api/v1/tip";
    const res = await fetch(host);
    if (!res.ok) throw new Error(`Koios tip HTTP ${res.status}`);
    const [tip] = (await res.json()) as Array<{ abs_slot: number }>;
    const cfg = SLOT_CONFIG_NETWORK[network === "Preprod" ? "preprod" : network === "Preview" ? "preview" : "mainnet"];
    const anchorSlot = tip.abs_slot - TIP_ANCHOR_LAG_SLOTS;
    const lowerMs = cfg.zeroTime + (anchorSlot - cfg.zeroSlot) * cfg.slotLength;
    return { lowerMs, upperMs: lowerMs + VALIDITY_WINDOW_MS };
  } catch (e) {
    console.error(`[sentinel] tip anchor failed (${e instanceof Error ? e.message : String(e)}); falling back to wall clock`);
    const nowMs = Date.now();
    return { lowerMs: nowMs, upperMs: nowMs + VALIDITY_WINDOW_MS };
  }
}

/** Live-context cache TTL: a spend proposal inspects against state read
 * at most this old, so a tool call never inspects stale state twice. */
const LIVE_CACHE_MS = 30_000;

export class LangChainSentinelAdapter implements AgentFrameworkAdapter {
  readonly framework = "langchain";
  readonly agentPkh: string;

  private liveCache: { at: number; ctx: LiveSpendContext } | null = null;
  private payerUtxos: UTxO[] = [];

  constructor(
    private readonly ctx: SentinelContext,
    agentPkh: string,
  ) {
    this.agentPkh = agentPkh;
  }

  /** Read policy + state + refs fresh from the chain (cached 30s). */
  async readLive(): Promise<LiveSpendContext> {
    const now = Date.now();
    if (this.liveCache && now - this.liveCache.at < LIVE_CACHE_MS) return this.liveCache.ctx;
    const { policy, policyUtxo, walletUtxos, stateUtxo, state } =
      await readLiveSpendContext(this.ctx.provider, this.ctx.config);
    if (walletUtxos.length === 0) throw new Error("no WalletFunds UTXO at the sentinel address");
    const walletUtxo = largestWalletUtxo(walletUtxos);
    if (!walletUtxo) throw new Error("no WalletFunds UTXO at the sentinel address");
    const live: LiveSpendContext = { policy, state, walletUtxo, stateUtxo, policyUtxo };
    this.liveCache = { at: now, ctx: live };
    return live;
  }

  /** Drop the cached live context — call after a confirmed state transition. */
  invalidateLiveCache(): void {
    this.liveCache = null;
  }

  setPayerUtxos(utxos: UTxO[]): void {
    this.payerUtxos = utxos;
  }

  async proposeSpend(
    request: SpendRequest,
    policy: PolicyDatum,
    state: SpendState,
  ): Promise<SpendOutcome> {
    // Refs come from the cached live read (same nonce as the passed state
    // when the caller used readLive(); otherwise re-read for fresh refs).
    let live = this.liveCache?.ctx ?? null;
    if (!live || live.state.nonce !== state.nonce || live.policy.agentPkh !== policy.agentPkh) {
      live = await this.readLive();
    }
    const payments = request.payments.map((p) => {
      const address = (p as Partial<ToolPayment>).address;
      if (!address) throw new Error("spend proposal is missing the destination bech32 address");
      return {
        address,
        recipientPkh: p.recipientPkh,
        lovelace: p.lovelace,
        // ResolvedPayment carries assets in unit form; ExternalPayment in split form.
        assets: (p.assets ?? []).map((a) => ({
          unit: `${a.policyId}${a.assetName}`,
          quantity: a.quantity.toString(),
        })),
      };
    });
    const { lowerMs, upperMs } = await tipAnchoredValidityMs(this.ctx.config.network);
    const nowMs = lowerMs;
    const proposal = {
      // Inspection takes ExternalPayment (split asset form), straight from the request.
      payments: request.payments.map((p) => ({
        recipientPkh: p.recipientPkh,
        lovelace: p.lovelace,
        assets: p.assets ?? [],
      })),
      signers: [policy.agentPkh],
      validityLowerMs: nowMs,
      validityUpperMs: upperMs,
      mintsAssets: false,
      consumesState: true,
      recreatesState: true,
      nextNonce: state.nonce + 1,
    };
    const inspection = inspectAgentSpend(policy, state, proposal);
    if (!inspection.valid || !inspection.nextState) {
      const rejection = sdkRejection(inspection.reasons, inspection);
      this.onRejection(rejection, request);
      return rejection;
    }
    try {
      const { txHex, nextState } = await buildAgentSpendTx(
        {
          config: this.ctx.config,
          blueprint: this.ctx.blueprint,
          policy,
          state,
          refs: {
            walletUtxo: live.walletUtxo,
            stateUtxo: live.stateUtxo,
            policyUtxo: live.policyUtxo,
            collateralUtxo: this.pickCollateral(),
            payerUtxos: this.payerUtxos,
          },
          payments,
          agentAddress: this.ctx.agentAddress,
          validityLowerMs: nowMs,
          validityUpperMs: upperMs,
        },
        { fetcher: this.ctx.provider, offline: this.ctx.offline },
      );
      const acceptance: SpendAcceptance = {
        rejected: false,
        unsignedTxCbor: txHex,
        inspection,
        nextState,
      };
      return acceptance;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const m = msg.match(/^spend rejected by SDK inspection: (.*)$/);
      const rejection = sdkRejection(m ? m[1].split("; ") : [msg]);
      this.onRejection(rejection, request);
      return rejection;
    }
  }

  async signTx(unsignedTxCbor: string): Promise<string> {
    return this.ctx.signWithAgentKey(unsignedTxCbor);
  }

  /** Submit a signed tx; returns the tx hash. */
  async submitSigned(signedTxHex: string): Promise<string> {
    return this.ctx.submitTx(signedTxHex);
  }

  /** The chain provider this adapter reads/submits through. */
  get provider(): KoiosProvider {
    return this.ctx.provider;
  }

  onRejection(rejection: SpendRejection, request: SpendRequest): void {
    const summary = request.payments
      .map((p) => `${p.lovelace} lovelace to ${p.recipientPkh.slice(0, 12)}…`)
      .join(", ");
    console.error(
      `[sentinel] spend REJECTED (${rejection.stage}): ${summary} — ${rejection.reasons.join("; ")}`,
    );
  }

  private pickCollateral(): UTxO {
    const candidates = this.payerUtxos
      .filter((u) => u.output.amount.length === 1)
      .sort((a, b) => {
        const la = BigInt(a.output.amount.find((x) => x.unit === "lovelace")?.quantity ?? "0");
        const lb = BigInt(b.output.amount.find((x) => x.unit === "lovelace")?.quantity ?? "0");
        return Number(lb - la);
      });
    if (candidates.length === 0) throw new Error("agent has no ADA-only UTXO for collateral");
    return candidates[0];
  }
}

/** Build an adapter wired to a live agent MeshWallet (owner key never involved). */
export async function createLiveAdapter(
  ctx: Omit<SentinelContext, "signWithAgentKey" | "submitTx"> & {
    agentWallet: MeshWallet;
  },
  agentPkh: string,
): Promise<LangChainSentinelAdapter> {
  const adapter = new LangChainSentinelAdapter(
    {
      ...ctx,
      signWithAgentKey: (hex) => ctx.agentWallet.signTx(hex, true),
      // Submit with retry: Koios's submit endpoint intermittently drops
      // connections (TxSubmitConnectionError, observed 2026-11-30).
      submitTx: (signed) => submitTxWithRetry(ctx.provider, signed),
    },
    agentPkh,
  );
  const agentUtxos = await ctx.provider.fetchAddressUTxOs(ctx.agentAddress);
  adapter.setPayerUtxos(agentUtxos);
  return adapter;
}

/** Confirm a submitted spend on-chain. */
export async function confirmSpend(provider: KoiosProvider, txHash: string): Promise<void> {
  await awaitTransactionConfirmation(provider, txHash, { timeoutMs: 180_000 });
}

export { resolvePaymentKeyHash };
