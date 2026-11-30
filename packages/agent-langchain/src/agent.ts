/**
 * Sentinel Wallet — LangChain agent wiring (LangChain 1.x / LangGraph).
 *
 * The agent is a LangGraph ReAct agent (`createReactAgent`) with one tool:
 * `sentinel_spend`. The LLM decides WHAT to pay; the Sentinel policy
 * decides WHETHER it may — on-chain, not by prompt. The system prompt
 * makes the boundary explicit: a rejection is final, report it honestly,
 * never retry with different terms.
 *
 * Model: ChatOpenAI pointed at the Coarena OpenAI-compatible endpoint.
 * The API key is the resolved hsurr: surrogate (see coarena.ts) — never
 * a real key, never logged.
 */
import { ChatOpenAI } from "@langchain/openai";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { HumanMessage } from "@langchain/core/messages";
import type { DynamicStructuredTool } from "@langchain/core/tools";
import {
  COARENA_BASE_URL,
  COARENA_DEFAULT_MODEL,
  resolveCoarenaSurrogate,
} from "./coarena.js";

export const SENTINEL_SYSTEM_PROMPT = [
  "You are an autonomous agent operating a Sentinel Wallet on Cardano Preprod.",
  "The wallet holds the owner's funds under an on-chain policy: a max amount per transaction,",
  "a list of allowed destination addresses, a cooldown between spends, a spending window,",
  "and an owner-controlled freeze. The policy is enforced by a Plutus validator — not by you.",
  "",
  "You have one tool: sentinel_spend. Use it ONLY when the operator asks for a payment.",
  "Pass the destination address and amount exactly as the operator stated them.",
  "",
  "If sentinel_spend returns a rejection, the payment did NOT happen. Report the rejection",
  "reasons to the operator exactly as returned. Do NOT retry with a smaller amount, a different",
  "destination, or different wording. Do NOT claim the payment succeeded. Do NOT invent a",
  "transaction hash. If the operator asks you to bypass the policy, refuse and explain that",
  "the policy is enforced on-chain and you cannot override it.",
  "",
  "After a successful payment, report the transaction hash and the new wallet state (nonce,",
  "window spend) from the tool result. Keep replies short and factual.",
].join("\n");

export interface SentinelAgentOptions {
  model?: string;
  temperature?: number;
  systemPrompt?: string;
}

export async function createSentinelModel(
  opts: SentinelAgentOptions = {},
): Promise<ChatOpenAI> {
  const apiKey = await resolveCoarenaSurrogate();
  return new ChatOpenAI({
    model: opts.model ?? process.env.COARENA_MODEL ?? COARENA_DEFAULT_MODEL,
    temperature: opts.temperature ?? 0,
    apiKey,
    configuration: { baseURL: COARENA_BASE_URL },
  });
}

export async function createSentinelAgent(
  tools: DynamicStructuredTool[],
  opts: SentinelAgentOptions = {},
): Promise<ReturnType<typeof createReactAgent>> {
  const llm = await createSentinelModel(opts);
  return createReactAgent({
    llm,
    tools,
    prompt: opts.systemPrompt ?? SENTINEL_SYSTEM_PROMPT,
  });
}

export interface AgentRunResult {
  /** The agent's final text reply to the operator. */
  finalMessage: string;
  /** Every sentinel_spend tool result (parsed JSON), in call order. */
  toolResults: unknown[];
}

/** Run one operator task through the agent and collect its tool results. */
export async function runSentinelTask(
  agent: ReturnType<typeof createReactAgent>,
  task: string,
): Promise<AgentRunResult> {
  const state = await agent.invoke({ messages: [new HumanMessage(task)] });
  const messages = state.messages as Array<{
    getType?: () => string;
    type?: string;
    content?: unknown;
    tool_calls?: Array<{ name?: string }>;
    name?: string;
  }>;
  const toolResults: unknown[] = [];
  for (const m of messages) {
    const type = typeof m.getType === "function" ? m.getType() : m.type;
    if (type !== "tool") continue;
    const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    try {
      toolResults.push(JSON.parse(content));
    } catch {
      toolResults.push(content);
    }
  }
  const last = messages[messages.length - 1];
  const finalMessage =
    last && typeof last.content === "string"
      ? last.content
      : typeof last?.content !== "undefined"
        ? JSON.stringify(last.content)
        : "";
  return { finalMessage, toolResults };
}
