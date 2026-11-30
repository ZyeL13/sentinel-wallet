/**
 * Sentinel Wallet — LangChain tool `sentinel_spend`.
 *
 * The LLM proposes a spend (destination + amount). The tool routes the
 * proposal through the Sentinel adapter: SDK inspection first, then the
 * on-chain validator. A rejection is returned to the LLM as a structured
 * JSON object — the tool NEVER rewrites the request to make it pass
 * (no amount trimming, no destination substitution, no silent retry).
 *
 * Tool result (always a JSON string, so the LLM can read it):
 *   success:   {"ok":true,"txHash":...,"totalSpendLovelace":"...","nextState":{...}}
 *   rejection: {"ok":false,"rejected":true,"stage":"sdk"|"chain","reasons":[...]}
 */
import { DynamicStructuredTool } from "@langchain/core/tools";
import { resolvePaymentKeyHash } from "@meshsdk/core";
import { isSpendAcceptance } from "@sentinel-wallet/adapters";
import { z } from "zod";
import type { LangChainSentinelAdapter, ToolPayment } from "./adapter.js";
import { confirmSpend } from "./adapter.js";

export const sentinelSpendSchema = z.object({
  to: z
    .string()
    .describe("Bech32 destination address (Preprod, addr_test1...). Must be an allowed destination in the wallet policy."),
  amountLovelace: z
    .number()
    .int()
    .positive()
    .describe("Lovelace to pay from the Sentinel Wallet (1 ADA = 1,000,000 lovelace)."),
  memo: z
    .string()
    .optional()
    .describe("Short memo for the operator log. Never put on-chain in v1."),
});

export type SentinelSpendInput = z.infer<typeof sentinelSpendSchema>;

export type SentinelSpendResult =
  | {
      ok: true;
      txHash: string;
      totalSpendLovelace: string;
      nextState: { nonce: number; windowSpend: string; lastSpendMs: number; frozen: boolean };
    }
  | { ok: false; rejected: true; stage: "sdk" | "chain"; reasons: string[]; detail?: string };

/**
 * Turn a raw ledger/submission error into one short, honest reason for the
 * operator. The full raw error is kept in `detail` — nothing is hidden,
 * the LLM just doesn't have to paste a 2KB JSON blob into its reply.
 */
export function summarizeChainError(msg: string): { reason: string; detail: string } {
  const m = msg.match(/OutsideValidityIntervalUTxO \(ValidityInterval \{invalidBefore = SJust \(SlotNo (\d+)\), invalidHereafter = SJust \(SlotNo (\d+)\)\}\) \(SlotNo (\d+)\)\)/);
  if (m) {
    return {
      reason:
        `ledger rejected the transaction: its validity interval starts at slot ${m[1]} but the chain was only at slot ${m[3]} when submitted (tip lag) — nothing landed on-chain; the spend can be rebuilt and retried`,
      detail: msg,
    };
  }
  if (/InsufficientCollateral|collateral/i.test(msg)) {
    return { reason: "ledger rejected the transaction: insufficient collateral — nothing landed on-chain", detail: msg };
  }
  return { reason: msg, detail: msg };
}

export function createSentinelSpendTool(
  adapter: LangChainSentinelAdapter,
  opts: { offline?: boolean } = {},
): DynamicStructuredTool {
  return new DynamicStructuredTool({
    name: "sentinel_spend",
    description:
      "Pay lovelace from the Sentinel Wallet (a Cardano smart wallet) to a bech32 address. " +
      "The payment is enforced by an on-chain Plutus policy: max per-tx amount, allowed destinations, " +
      "cooldown, spending window, and freeze state. If the policy rejects the payment, the tool returns " +
      "a structured rejection with reasons — do NOT retry with a smaller amount or a different destination; " +
      "report the rejection to the operator exactly as returned. Only call this tool when the operator asked for a payment.",
    schema: sentinelSpendSchema,
    func: async (input: SentinelSpendInput): Promise<string> => {
      const result = await executeSentinelSpend(adapter, input, opts);
      return JSON.stringify(result);
    },
  });
}

/**
 * Execute one proposed spend end-to-end (used by the tool and directly by
 * tests). Pure function of the adapter + input; no LLM involved.
 */
export async function executeSentinelSpend(
  adapter: LangChainSentinelAdapter,
  input: SentinelSpendInput,
  opts: { offline?: boolean } = {},
): Promise<SentinelSpendResult> {
  const amount = BigInt(input.amountLovelace);
  const recipientPkh = resolvePaymentKeyHash(input.to);
  const live = await adapter.readLive();
  const payment: ToolPayment = {
    recipientPkh,
    lovelace: amount,
    assets: [],
    address: input.to,
  };
  const outcome = await adapter.proposeSpend(
    { payments: [payment], memo: input.memo },
    live.policy,
    live.state,
  );
  if (!outcome.rejected && isSpendAcceptance(outcome)) {
    const signed = await adapter.signTx(outcome.unsignedTxCbor);
    if (opts.offline) {
      // Test mode: no submission; return a deterministic stand-in hash.
      return {
        ok: true,
        txHash: "offline-no-submission",
        totalSpendLovelace: amount.toString(),
        nextState: {
          nonce: outcome.nextState.nonce,
          windowSpend: outcome.nextState.windowSpend.toString(),
          lastSpendMs: outcome.nextState.lastSpendMs,
          frozen: outcome.nextState.frozen,
        },
      };
    }
    let txHash: string;
    try {
      txHash = await adapter.submitSigned(signed);
      await confirmSpend(adapter.provider, txHash);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const { reason, detail } = summarizeChainError(msg);
      return { ok: false, rejected: true, stage: "chain", reasons: [reason], detail };
    }
    adapter.invalidateLiveCache();
    return {
      ok: true,
      txHash,
      totalSpendLovelace: amount.toString(),
      nextState: {
        nonce: outcome.nextState.nonce,
        windowSpend: outcome.nextState.windowSpend.toString(),
        lastSpendMs: outcome.nextState.lastSpendMs,
        frozen: outcome.nextState.frozen,
      },
    };
  }
  return {
    ok: false,
    rejected: true,
    stage: outcome.stage,
    reasons: outcome.reasons,
  };
}
