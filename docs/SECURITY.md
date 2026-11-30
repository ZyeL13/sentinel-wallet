# Sentinel Wallet — Security Notes

## Key handling (non-negotiable)

- Private keys and mnemonics **never** appear in logs, error messages,
  committed files, or chat output. The CLI reads them only from the
  environment (`SENTINEL_OWNER_MNEMONIC` / `SENTINEL_AGENT_MNEMONIC`) or a
  `0600` config file, and only for the process that signs.
- Preprod-only fresh mnemonics for demo/testing. Never reuse a mainnet key.
- The agent hot key is a **spending** key only: it can sign agent spends,
  never admin actions (enforced on-chain, not by key hygiene).
- The owner cold key signs policy updates, freeze/unfreeze and recovery.
  Keep it offline between admin operations.

## Input validation

- Every datum decoded from chain is validated structurally (constructor,
  field count, field types, hash lengths) before use — see SDK
  `datum.ts` (`DatumError` on malformed input). A malformed datum is a
  rejection, never a fallback to defaults.
- Policy parameters are validated before deployment (`validatePolicyDatum`):
  owner ≠ agent, positive limits, `max_window_spending >= max_tx_lovelace`,
  non-empty allow-list, `policy_version == 1`.
- The SDK never silently rewrites a proposed transaction to make it pass
  (no amount trimming, no destination substitution). If a proposal cannot
  be adapted safely, it is rejected with reasons.

## Determinism and fallbacks

- Transaction construction is deterministic given (policy, state, proposal):
  same inputs → same validity bounds, same state transition, same outputs.
- No silent fallbacks on security-critical paths:
  - Provider read fails → the operation fails, it does not proceed with
    stale policy/state.
  - Policy UTXO missing / NFT check ambiguous → spend is refused.
  - Validity interval unbounded → spend is refused (spend instant undefined).
- The on-chain validator is the security boundary. Off-chain validation is
  an optimisation. Any disagreement is a bug in the SDK, fixed in the SDK.

## What the validator guarantees — and what it does not

Guaranteed (tested in `aiken check`): see `docs/THREAT_MODEL.md` table.

Not guaranteed:
- The owner key staying secret (operational).
- An in-flight agent spend landing before a freeze confirms (see
  `docs/ARCHITECTURE.md` — bounded by per-tx/window limits).
- Liveness: if the owner loses the cold key, funds at the script address
  can only move via agent spends within policy (or not at all once the
  agent expires). There is no backdoor recovery. Keep a secure backup.

## Audit status

- Aiken validators: unit + adversarial tests via `aiken check`
  (see `contracts/BUILD_NOTES.md` for the exact run).
- No third-party audit has been performed. Do not deploy to mainnet with
  real funds on the basis of this repository alone.
- Dependencies: Aiken stdlib v4.0.0 (pinned by `aiken new`), MeshJS 1.9.2
  (pinned). No `vodka`/`cocktail` helpers in the validator path — the
  validator is stdlib-only by design, to keep the trusted base small.
