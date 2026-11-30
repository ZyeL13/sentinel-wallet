/**
 * Sentinel Wallet — Coarena LLM access (LangChain integration).
 *
 * The Coarena API key is NEVER in this file, in an env var, or in a log.
 * It is resolved at runtime as an `hsurr:` surrogate from authd via the
 * custom.coarena-answering connector (the Dialectica answering agents'
 * own $1/day account) and passed to ChatOpenAI as the apiKey; Sentinel
 * swaps the surrogate for the real key on egress to the registered host
 * coarena.ai. The surrogate value itself is never printed.
 *
 * Free models on this account (verified 2026-11-18): gpt-6-luna,
 * gemini-3-8-flash, deepseek-v4-1-flash-1017. Everything else 402s.
 */
import { execFile } from "node:child_process";

export const COARENA_BASE_URL = "https://coarena.ai/api/v1";
export const COARENA_CREDENTIAL_NAME = "custom.coarena-answering";
export const COARENA_DEFAULT_MODEL = "gpt-6-luna";
export const COARENA_FREE_MODELS = [
  "gpt-6-luna",
  "gemini-3-8-flash",
  "deepseek-v4-1-flash-1017",
] as const;

/** Resolve the Coarena API-key surrogate for this process (never logged). */
export function resolveCoarenaSurrogate(): Promise<string> {
  const script = [
    "import sys",
    "sys.path.insert(0, '/opt/muse/skills/custom-connector-setup/bin')",
    "from dynamic_credentials import dynamic_credential_entry",
    `entry = dynamic_credential_entry(${JSON.stringify(COARENA_CREDENTIAL_NAME)})`,
    "sys.stdout.write(entry['surrogate'])",
  ].join("; ");
  return new Promise((resolve, reject) => {
    execFile("python3", ["-c", script], { timeout: 15_000 }, (err, stdout) => {
      if (err) {
        reject(new Error(`could not resolve Coarena credential (${COARENA_CREDENTIAL_NAME}): ${err.message}`));
        return;
      }
      const surrogate = stdout.trim();
      if (!surrogate.startsWith("hsurr:")) {
        reject(new Error("Coarena credential resolution did not return a surrogate"));
        return;
      }
      resolve(surrogate);
    });
  });
}
