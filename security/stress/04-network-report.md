# RED TEAM 04 — Network Chaos and Provider Reliability

**Project:** Sentinel Wallet (Cardano DevX hackathon entry)
**Date:** 2026-11-30
**Auditor:** yè (red-team phase, commissioned by zyel)
**Target under test:** `packages/sdk/src/submit.ts` (`submitTxWithRetry`), `packages/sdk/src/fetch.ts` (`retryingFetcher`), `packages/monitor/src/index.ts` (`SentinelMonitor`), `packages/cli/src/tx.ts` (`previewAndSubmit`, `appendEvent`, `waitForConfirmation`), Koios Preprod integration via MeshJS 1.9.2
**Repo state:** git commit `42b0ccc` + untracked `security/` (this audit's files only); no production file modified
**Tooling:** Node 24.22.1, mock harness + one live Preprod wallet

## Mission rules (as commissioned)

- Stress-test the SDK, Koios integration, MeshJS transaction builder, retry mechanisms, and monitor under unreliable network conditions.
- Do NOT fix code. Do not modify production code. No mainnet. No private key exposure.
- Use mocks or a local controlled proxy for fault injection. Only disposable Preprod wallets for live verification.
- Do NOT attempt the RT-01 forged-state plant — a separate, stopped line of work, not part of this mission.

**Compliance:** no production file was modified (git status clean except the new `security/` directory). All fault injection ran through a wrapper that delegates to the real provider or to a simulated ledger — no MITM, no network interference. Live work used ONE fresh disposable Preprod wallet on throwaway demo keys. No mainnet transaction was built or submitted. No mnemonic or private key was printed, logged, or committed (the mock harness uses address strings only and a fake signer; the live scripts read `.demo-keys/` exactly like the existing adversarial-live script does).

## Method

Two harnesses, both under `security/stress/`:

1. **Mock / fault-injection harness — `rt04-mock.mjs`** (29 checks). A simulated ledger (`MockChain`: in-memory UTXO set, validity-interval enforcement against a mock tip, mempool + delayed confirmation, duplicate rejection) wrapped in a fault-injecting proxy (`makeFaulty`: per-method rules — throw with a realistic message, empty list, stale list, delay, drop-response-after-success — with exact invocation counting). The harness exercises the **real** SDK functions (`submitTxWithRetry`, `retryingFetcher`, `previewAndSubmit`, `waitForConfirmation`, `findSentinelUtxos`) and the **real** `SentinelMonitor` class against the mock. Builds use the real `buildAgentSpendTx` with `offline: true` (completeSync) and real datum CBOR, so the transaction bytes are genuine — only evaluation and submission are simulated.
2. **Live verification — `rt04-live.mjs` + `rt04-crash-child.mjs` + `rt04-reconcile.mjs` + `rt04-recover-retry.mjs`.** One fresh Preprod wallet (setup `1f4845d1…`, funding `cb2e3dc0…`, 20 tADA, cooldown 0, policy `1de49e34…`, sentinel `addr_test1wq6m5uwluu3fnqf67g7t500msj0jhy3vyj9hcvyq3fdv8yg2m4tdt`) for the end-to-end response-loss check (S5) and the crash/restart check (S13/S14). Raw log: `rt04-log-2026-11-30.jsonl`.

**Mock fidelity limits (stated, not hidden):** the mock does not run Plutus evaluation (offline builds), does not track fee-payer UTXO selection (only the sentinel-relevant funds + state inputs/outputs), does not verify signatures, and uses emulated Koios error strings ("HTTP 429 Too Many Requests", "transaction already in the mempool", "TxCmdTxSubmitConnectionError…"). Mock timings use shortened retry intervals (100 ms–2 s) where the production defaults are 3–5 s; elapsed times below are mock-scale unless marked live. Where a mock result depends on an emulated string, the report says so.

## Verdict

**The retry logic cannot duplicate spending — proven** (identical bytes, same hash; the ledger rejects duplicates; mock S4/S7/S11a all show exactly one submission landing). **But a successful transaction CAN be incorrectly reported as rejected — proven twice:** at the SDK layer (R4-02) and in the CLI's own monitor log when confirmation lands after its 60-second fallback window (R4-01, HIGH). **A failed read CAN be interpreted as an empty wallet — proven** (R4-03). **The monitor CAN produce false success and false rejection — proven** across seven sub-cases (R4-06). **The CLI cannot fully recover after a process restart — proven in part:** a fresh process reconciles from the chain *if* the tx hash was durably recorded out-of-band, but the CLI itself writes no durable "submitted, awaiting confirmation" record, so a crash leaves the monitor silent about the tx (R4-07, live). **The system does NOT distinguish submitted / confirmed / rejected / unknown — proven:** there is no "unknown" state anywhere in the CLI return value or the monitor snapshot (R4-06g, S6b).

**Totals: 29 mock checks — 15 PASS, 14 FINDING, 0 FAIL. Live: 3 checks — 1 PASS (cleanup recover), 2 FINDING (S5, S13/S14).**

---

## Findings

### R4-01 — HIGH — CLI records a false rejection when confirmation lands after its 60-second fallback

**Location:** `packages/cli/src/tx.ts`, `previewAndSubmit` catch block — `waitForConfirmation(provider, hash, 60_000)`, then appends `rejected_chain` and rethrows.

**Evidence (mock S6c):** submit succeeded on the mock chain but the response was dropped; the mock confirmed the tx 75 s later. The CLI threw after 65,019 ms ("transaction already in the mempool"), the monitor log contains `spend_rejected_chain: true`, and the tx was on chain afterwards (`onChainAfter: true`).

**Why it matters:** the 60-second window is shorter than provider lag actually observed on Koios Preprod — the Koios node tip lagged wall-clock time by ~75 s on 2026-11-30 (documented in `submit.ts` itself, which is why the submit budget is 180 s). A tx that is merely slow is permanently recorded as rejected in the operator's source of truth, and the thrown error tells the caller the spend failed when it succeeded. An operator who trusts the log may retry the spend with a new transaction and move funds twice, or report a loss that never happened.

**Minimal reproducible test:** `rt04-mock.mjs`, scenario S6c (confirmDelayMs 75,000; submit rule `dropAfterSuccess`).

**Status: PROVEN (mock).** Live relevance: the live S5 run hit the same code path shape (see R4-08) — the fallback did run (72 s elapsed) and the rejection it recorded was genuine there, so the live run does not contradict this finding.

### R4-02 — MEDIUM — `submitTxWithRetry` reports a landed transaction as a failure

**Location:** `packages/sdk/src/submit.ts`. After the node accepts a tx but the response is lost (connection error), the retry re-submits the identical bytes; the node rejects the duplicate ("transaction already in the mempool"), which matches no retry pattern, so the function throws.

**Evidence (mock S5a):** 2 submit invocations; threw "transaction already in the mempool"; tx on chain: true.

**Why it matters:** any caller that does not implement the CLI's 60-second confirmation fallback — direct SDK users, the LangChain adapter, scripts — will treat a successful spend as a rejection. The function is the SDK's public submission path, and its contract ("returns the tx hash on success") is violated in exactly the case it was built to handle (the docstring itself describes this scenario). The CLI mitigates it (mock S5b: `previewAndSubmit` returned `confirmed=true` in 5,037 ms, monitor `rejected: false, confirmed: true`); the SDK alone does not.

**Minimal reproducible test:** `rt04-mock.mjs`, scenario S5a.

**Status: PROVEN (mock).**

### R4-03 — MEDIUM — A failed/empty read is interpreted as "wallet not initialised"

**Location:** `packages/sdk/src/fetch.ts` (`retryingFetcher` returns `[]` after 3 attempts when the provider persistently returns an empty list) → `packages/cli/src/tx.ts` `findSentinelUtxos` / `findPolicyUtxo`.

**Evidence (mock S2b):** provider persistently returns `[]` for a funded address; the read layer returns `[]` after 3 attempts; `findSentinelUtxos` throws "spending-state UTXO not found at the sentinel address". The same error is thrown for a genuinely uninitialised wallet — the two states are indistinguishable to the caller. (Mock S1c: a genuinely empty address also returns `[]` after the full retry budget — there is no signal distinguishing "empty" from "provider broken".)

**Why it matters:** during a Koios outage (empty reads were observed live on 2026-11-30, ~1 read in 5 for several minutes), the CLI aborts live runs with a misleading diagnosis, and an operator may conclude a funded wallet is empty or uninitialised. Every read of a genuinely empty address also pays the full retry budget (default 3 attempts × 3 s ≈ 6 s per read).

**Minimal reproducible test:** `rt04-mock.mjs`, scenario S2b.

**Status: PROVEN (mock).**

### R4-04 — MEDIUM — Stale UTXO data is undetectable at the read layer

**Location:** `packages/sdk/src/fetch.ts`. `retryingFetcher` retries on throw OR on an empty list — but a non-empty stale list is returned on the first attempt with no verification. There is no tip/slot check, no staleness signal of any kind.

**Evidence (mock S3):** provider returns a pre-spend snapshot on every read; the read layer returns it after 1 attempt in 56 ms (no retry, no signal). A spend built from the stale snapshot is rejected at submit with `BadInputsUTxO`; chain nonce stays 1 (no wrong-state spend).

**Why it matters:** the ledger is the only backstop. Any code path that trusts a read without submitting — e.g. `wallet status`, balance displays, policy reads, a spend built and held before submission — can act on stale data. The failure is fail-safe at submit time (the ledger rejects), but it is not fail-evident at read time.

**Minimal reproducible test:** `rt04-mock.mjs`, scenario S3.

**Status: PROVEN (mock).**

### R4-05 — MEDIUM — HTTP 429 and HTTP 500 are not retried on submission

**Location:** `packages/sdk/src/submit.ts`, `isRetryableSubmitError`. The retry list matches `OutsideValidityInterval`, `TxSubmitConnectionError`, `socket`, `ECONN|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN`, `fetch failed|network error|502|503|504`. It does **not** match 429 or 500.

**Evidence (mock S8a, S9):** submitter throws "HTTP 429 Too Many Requests" → threw after 1 submit invocation, chain submitCount 0. Same for "HTTP 500 Internal Server Error" → 1 invocation, chain 0. By contrast the read side retries both (mock S8b: 429 on read recovered after 3 attempts — the read wrapper retries on ANY throw, so the two layers are asymmetric).

**Why it matters:** 429 (rate limiting) and 500 (transient server error) are the most routine transient failures a provider returns under load — exactly the conditions this retry layer exists for. A single 429/500 during submission fails an otherwise valid spend immediately, while the same error on a read is retried and recovered.

**Minimal reproducible test:** `rt04-mock.mjs`, scenarios S8a, S9. (Error strings emulated; the retry-list gap is verified by code reading.)

**Status: PROVEN (mock + code).**

### R4-06 — MEDIUM — The monitor has no dedup, no ordering, no monotonicity, and no "unknown" state

**Location:** `packages/monitor/src/index.ts`, `SentinelMonitor.record` / `apply` / `snapshot`. Events are appended and applied in arrival order; counts are event counts, not unique-tx counts; state fields are last-write-wins; the ring buffer evicts old events but `snapshot()` counts only what remains; `confirmedWindowSpendLovelace` sums every `spend_confirmed` ever recorded.

**Evidence (mock S15, all against the real `SentinelMonitor` class):**

| Sub-case | Input | Snapshot (actual) | Ground truth |
|---|---|---|---|
| S15a duplicate `spend_confirmed`, same txHash twice | 1 spend, 1,000,000 | `spendsConfirmed=2`, windowSpend `2000000` | 1 / 1,000,000 |
| S15b out-of-order `state_changed` (nonce 5, then stale nonce 3) | nonce 5 is latest | `lastStateNonce=3` | 5 |
| S15c stale `wallet_frozen` replayed after `wallet_unfrozen` | unfrozen at 09:04 | `frozen=true` | false |
| S15d out-of-order `spend_confirmed` (older timestamp last) | latest spend 09:01 | `lastSpendAt=08:00` | 09:01 |
| S15e ring eviction (maxEvents=5, 8 events incl. 2 confirmed) | 8 events, 2 confirmed | `eventsSeen=5`, `spendsConfirmed=0` | 8 / 2 |
| S15f 60-day-old `spend_confirmed` | current window 1,000,000 | `confirmedWindowSpendLovelace=6000000` | 1,000,000 |
| S15g `spend_submitted` with no confirm/reject | submitted, outcome unknown | submitted=1, confirmed=0, rejected=0, **no "unknown" field** | unknown |

**Why it matters:** the monitor is the operator's source of truth for "how much was spent in this window" and "is the wallet frozen". A duplicate event doubles the reported window spend (S15a); a stale event can flip the wallet to "frozen" (S15c); the "current window" figure is actually an all-time sum (S15f); and once the ring buffer evicts, historical counts silently drop (S15e). The monitor's own docstring is honest about its visibility limits ("the monitor never claims to see every rejected on-chain tx"), but the snapshot fields overclaim: `confirmedWindowSpendLovelace` is labelled per-window and is not, and counts are presented as facts rather than event counts. The CLI side has the same gap: `previewAndSubmit` returns `{txHash, confirmed}` where `confirmed: false` conflates "rejected" with "not observed within 180 s" (mock S6b: `waitForConfirmation=false` after 16,003 ms for a 10 s budget — the wait also overshoots its budget by up to one ~5 s poll interval — while the tx was on chain afterwards), and no monitor event is emitted in that path.

**Minimal reproducible test:** `rt04-mock.mjs`, scenario S15 (a–g).

**Status: PROVEN (mock, real class).**

### R4-07 — MEDIUM (live) — After a crash, the monitor knows nothing; recovery depends on an out-of-band hash record

**Location:** `packages/cli/src/tx.ts`, `previewAndSubmit` — the `submitted` event is appended only after `submitTxWithRetry` returns, and the `confirmed` event only after `waitForConfirmation`. There is no durable "submitted, awaiting confirmation" record written before or during submission.

**Evidence (live S13/S14, Preprod):** the crash child submitted spend `453cc82b0bfb4e60d93b84537cc21be4218962282925cfac4b2cf63869bf671b`, wrote the hash to a file, and was SIGKILLed mid-confirmation-wait. A FRESH process (`rt04-reconcile.mjs`) reconciled purely from the chain: `fetchTxInfo` found it (block `0937803f9ec21fd773695218bb919aba01a23c78e7785f9f8bd7390070355cbe`), `awaitTransactionConfirmation` returned true, state read-back nonce 1, windowSpend 1,000,000. But the monitor log contains no mention of the crash tx (`monitorKnowsTx: false`), and the final state nonce is 1.

**Why it matters:** reconciliation works — but only because the child happened to write the hash to a file before dying. Had the process died between the node accepting the tx and any record being written, the operator would have a wallet whose state advanced (nonce 1) with no local record of which transaction did it. `wallet status` reads chain state (it would show nonce 1) but cannot attribute the change to a tx hash. The system has no crash-safe submission journal.

**Minimal reproducible test:** `rt04-live.mjs` (crash + reconcile) with `rt04-crash-child.mjs` / `rt04-reconcile.mjs`.

**Status: PROVEN (live).**

### R4-08 — INFORMATIONAL (live) — The shared agent/owner addresses are a real contention surface under parallel operation

**Evidence (live):** the live S5 spend (`5f28906fcf3c3631e8c0c3e9ebd5dc4d9950f3777cc023032bb94a9391a486f3`) never landed: the node rejected it with `BadInputsUTxO` on an input from the funding tx (`cb2e3dc0…`, the agent's 10 tADA funding UTXO) plus `InsufficientCollateral` / `NoCollateralInputs` — the agent's collateral UTXO was consumed by a parallel mission (RT-02/03/05 run concurrently on the same demo keys) between build and submit. The CLI threw after 72,236 ms (3 submit calls) and recorded `spend_rejected_chain`; the rejection was genuine (verified 10 min later: the hash is still not on chain; nonce stayed 0). The first cleanup recover attempt died the same way (`BadInputsUTxO` on owner input `5da42a87…#1`); a retry with fresh reads succeeded (`750ac67366addbb8206c6e6a6b1dad80744b6ee30b41bb7cb19ff64bbc891e58`, 19,000,000 recovered, wallet UTXOs 0, nonce 1).

**Why it matters (and what it is not):** this is not a product bug — the ledger correctly rejected spends built on consumed inputs, and no funds were lost or double-spent. But it proves the operational hazard the mission brief warned about: with several clients sharing one agent/owner address, builds go stale within seconds, and any retry logic that matches only on `BadInputsUTxO` will miss the collateral-shaped form of the same failure (the live S5 error's headline was `InsufficientCollateral`, not `BadInputsUTxO`). It also means the live response-loss rescue (mock S5b) was **not** exercised live — the injected fault never triggered because the underlying submit failed validation first. Live S5 is therefore recorded as a FINDING about contention, not as proof of the rescue path.

**Status: PROVEN (live).** Severity Informational — an operational finding, not a code defect.

---

## Defences that held (tested, no finding)

| Area | Evidence |
|---|---|
| **Retry cannot duplicate spending** | Mock S4 (connection drop mid-submit: 2 invocations, same hash, chain submitCount 1, on chain), S7 (validity-interval retries: 7 invocations, identical bytes land once after the tip advances, chain submitCount 1), S11a (duplicate submit: second attempt threw after 3 ms, chain submitCount 1). Retries always re-submit identical bytes; the ledger is the dedup layer. |
| **Read timeouts surface as errors, never as empty** | Mock S1a (persistent timeout: threw after 3 attempts), S12b (same, read side). `retryingFetcher` throws the last error when every attempt throws — it never returns `[]` for a transport failure. |
| **Transient read failures recover** | Mock S1b (timeout ×2 then ok), S2a (empty ×2 then data), S8b (429 ×2 then ok), S10a (DNS ×2 then ok) — all returned the real UTXO list on attempt 3. |
| **Validity-interval rejection is retried, then the identical tx lands** | Mock S7: 7 invocations over 12,042 ms (12 s budget, 2 s interval), then after the tip advanced 61 s the same bytes returned the same hash and confirmed; chain submitCount 1. |
| **Duplicate submission fails fast, CLI rescues it** | Mock S11a (SDK: 3 ms to reject) and S11b (CLI: duplicate error + confirmed on chain → returned `confirmed=true`, no false rejection in the monitor). |
| **Delayed confirmation inside the budget is observed** | Mock S6a: 30 s delay, `waitForConfirmation(180 s)` returned true after 30,017 ms. |
| **DNS / connection errors are retried on both layers** | Mock S10a (read) and S10b (submit, `EAI_AGAIN` once then ok, 2 invocations, chain 1). |
| **Retry budgets expire cleanly** | Mock S12a (submit, 10 s budget: threw after 10,010 ms, 6 invocations, chain 0) and S12b (read, 3 attempts). No runaway retries, no partial submission. |
| **Crash + restart reconciliation from the chain works** | Live S13/S14: fresh process confirmed the crashed tx via `fetchTxInfo` + state read-back (nonce 1, windowSpend 1,000,000). |
| **Recovery after contention succeeds with fresh reads** | Live cleanup: first recover attempt failed on a stale owner input; retry with fresh reads confirmed, 19,000,000 lovelace recovered, wallet UTXOs 0. |

## Core questions — answered

1. **Can retry logic accidentally duplicate spending?** No — proven (S4, S7, S11a). Retries re-submit identical bytes; the ledger rejects the duplicate. The only duplication observed is in the monitor (S15a), not on chain.
2. **Can a successful transaction be incorrectly reported as rejected?** Yes — proven twice: at the SDK layer (R4-02 / S5a) and in the CLI monitor log when confirmation lands after the 60 s fallback (R4-01 / S6c).
3. **Can a failed read be interpreted as an empty wallet?** Yes — proven (R4-03 / S2b): a persistent empty read makes `findSentinelUtxos` throw "spending-state UTXO not found", identical to an uninitialised wallet.
4. **Can the monitor produce false success or false rejection?** Yes, both directions — proven (R4-06): false rejection (S6c), double-counted success (S15a), all-time sum labelled as current-window (S15f), stale "frozen" (S15c), history loss by eviction (S15e).
5. **Can the CLI recover safely after process restart?** Partially — proven (R4-07, live): chain-based reconciliation works when the hash is known, but the CLI writes no durable pre-confirmation record, so a crash leaves the monitor silent and the tx unattributable from local state alone.
6. **Does the system distinguish submitted, confirmed, rejected, and unknown states?** No — proven (S6b, S15g): there is no "unknown" state in the CLI return value (`{confirmed: false}` conflates rejected with not-yet-observed) or in the monitor snapshot (no unknown bucket, no event emitted on confirmation timeout).

## Test matrix

| # | Scenario | Mode | Result |
|---|---|---|---|
| 1 | Koios read timeout (persistent / transient / genuinely empty) | mock S1a/b/c | PASS / PASS / PASS |
| 2 | Koios returns empty UTXO list (transient / persistent) | mock S2a/b | PASS / **FINDING R4-03** |
| 3 | Koios returns stale UTXO data | mock S3 | **FINDING R4-04** |
| 4 | Node connection drops during submission | mock S4 | PASS |
| 5 | Submission succeeds but response is lost | mock S5a/b; live S5 | **FINDING R4-02** (SDK) / PASS (CLI mock) / **FINDING R4-08** (live: pre-empted by contention) |
| 6 | Transaction confirmation delayed (30 s / past budget / past 60 s fallback) | mock S6a/b/c | PASS / **FINDING** / **FINDING R4-01** |
| 7 | Rejected due to validity interval | mock S7 | PASS |
| 8 | Provider returns HTTP 429 | mock S8a/b | **FINDING R4-05** (submit) / PASS (read) |
| 9 | Provider returns HTTP 500 | mock S9 | **FINDING R4-05** |
| 10 | Intermittent DNS / connection failure | mock S10a/b | PASS / PASS |
| 11 | Duplicate submission attempts | mock S11a/b | PASS / PASS |
| 12 | Retry budget expires (submit / read) | mock S12a/b | PASS / PASS |
| 13 | Process crashes immediately after submission | live S13 | **FINDING R4-07** (reconciled, monitor silent) |
| 14 | Process restarts with unresolved status | live S14 | **FINDING R4-07** (see S13) |
| 15 | Monitor receives duplicate / out-of-order events | mock S15a–g | **FINDING R4-06** (all seven sub-cases) |

## Retry counts and elapsed time (mock scale unless marked live)

| Check | Attempts / invocations | Elapsed | Outcome |
|---|---|---|---|
| S1a read timeout (persistent) | 3 attempts | 206 ms | threw |
| S1b read timeout (transient) | 3 attempts | ~201 ms | recovered |
| S2a empty list (transient) | 3 attempts | ~200 ms | recovered |
| S4 conn drop on submit | 2 submit invocations | 107 ms | 1 tx on chain |
| S5a response lost (SDK) | 2 submit invocations | — | threw; tx on chain |
| S5b response lost (CLI) | — | 5,037 ms | confirmed=true |
| S6a confirmation delayed 30 s | — | 30,017 ms | confirmed |
| S6b confirmation delayed past 10 s budget | — | 16,003 ms (budget overshoot ~6 s) | false; tx on chain later |
| S6c submit error + confirm at 75 s | — | 65,019 ms to throw | false rejection recorded; tx on chain later |
| S7 validity interval | 7 invocations, then 1 resubmit | 12,042 ms + resubmit | 1 tx on chain |
| S8a HTTP 429 submit | 1 invocation | — | threw immediately |
| S9 HTTP 500 submit | 1 invocation | — | threw immediately |
| S10b DNS on submit | 2 invocations | — | 1 tx on chain |
| S11a duplicate submit | 2nd attempt rejected in 3 ms | — | 1 tx on chain |
| S12a retry budget expires (submit, 10 s) | 6 invocations | 10,010 ms | threw; chain 0 |
| S12b retry budget expires (read, 3 attempts) | 3 attempts | 201 ms | threw |
| LIVE S5 response lost (Preprod) | 3 submit calls | 72,236 ms | threw; tx never landed (contention) |
| LIVE S13/14 crash + reconcile | — | child killed ~9 s after submit; reconciler confirmed within its 180 s budget | confirmed |
| LIVE cleanup recover | attempt 1 failed; attempt 2 confirmed | — | 19,000,000 recovered |

Note on mock timings: the harness uses shortened intervals (100 ms–2 s) so absolute elapsed times are mock-scale; the production defaults are 3 s (read delay) and 5 s (submit interval) with a 180 s submit budget. Invocation/attempt counts are exact and unaffected by the scaling.

## Live transaction hashes (Preprod)

| Tx | Hash | Outcome |
|---|---|---|
| Setup (fresh RT-04 wallet) | `1f4845d1f97c98bd63babefce26ca7b1a837b6249576cb3e11fab2bfff153ea9` | confirmed |
| Funding (20 tADA + 10 tADA agent) | `cb2e3dc086a6841e2f451cce2512748a73745d9ff22bda6a902e35f3fa2748e7` | confirmed |
| LIVE S5 spend (1 tADA, response-loss test) | `5f28906fcf3c3631e8c0c3e9ebd5dc4d9950f3777cc023032bb94a9391a486f3` | **never landed** — rejected `BadInputsUTxO` (agent collateral UTXO consumed by a parallel mission) + `InsufficientCollateral`; `spend_rejected_chain` recorded (genuine) |
| LIVE S13 crash-child spend (1 tADA) | `453cc82b0bfb4e60d93b84537cc21be4218962282925cfac4b2cf63869bf671b` | **confirmed** (block `0937803f9ec21fd773695218bb919aba01a23c78e7785f9f8bd7390070355cbe`); reconciled by a fresh process after SIGKILL |
| LIVE cleanup recover (19 tADA) | `750ac67366addbb8206c6e6a6b1dad80744b6ee30b41bb7cb19ff64bbc891e58` | confirmed |

Final live wallet state (verified by fresh read): funds UTXO 0 (recovered), state UTXO 2,000,000 lovelace, nonce 1, windowSpend 1,000,000, frozen false. The 2 tADA state UTXO remains locked by design (known limitation, same as RT-01's scope notes).

## Monitor event consistency

- Mock S5b: after a rescued response-loss, the monitor log holds `spend_submitted` + `spend_confirmed` and no `spend_rejected_chain` — consistent.
- Mock S6c: after a late confirmation, the monitor log holds `spend_rejected_chain` for a tx that later confirmed — **inconsistent, permanently wrong** (R4-01).
- Mock S11b: after a duplicate resubmission, the monitor holds `spend_submitted` + `spend_confirmed`, no rejection — consistent.
- Mock S15: the in-memory monitor diverges from ground truth under duplicates, out-of-order delivery, eviction, and old timestamps — **inconsistent in seven distinct ways** (R4-06).
- Live S13/S14: the monitor log contains **no event at all** for a confirmed spend (`453cc82b…`) because the submitting process died before recording anything — **silent, not wrong, but unrecoverable from local state** (R4-07).
- Live S5: the monitor's `spend_rejected_chain` for `5f28906f…` is **accurate** — the tx genuinely never landed (verified 10 min later). The rejection path works when the rejection is real.

## Data loss / state inconsistency

- **No on-chain double-spend or fund loss in any scenario.** Every rejected or duplicated submission left the ledger in a consistent state; the mock chain's nonce/window advanced exactly once per confirmed spend, and the live wallet's final state (nonce 1, windowSpend 1,000,000, funds recovered 19,000,000) reconciles exactly with the two confirmed spends (one crash-child spend of 1,000,000; the S5 spend never landed).
- **Monitor-side data loss is real:** ring-buffer eviction silently drops history from `snapshot()` (S15e); the "current window" figure is an all-time sum (S15f); duplicate/out-of-order events corrupt counts and flags (S15a–d); and a crashed process leaves no monitor trace at all (live S13/S14).
- **One harness-side note (not a product issue):** the live scripts' first contention-retry matcher looked only for `BadInputsUTxO` and missed the collateral-shaped form of the same failure (`InsufficientCollateral`); the retry in `rt04-recover-retry.mjs` matches the wider set and succeeded on attempt 2.

## What remains untested

- Real (non-emulated) HTTP 429/500, DNS failure, and node connection drops during submission — emulated at the wrapper; the retry-list gap (R4-05) is verified by code reading plus the emulated test.
- Live response-loss rescue (mock S5b proves the mechanism; live S5 was pre-empted by contention — R4-08). A re-run with a dedicated agent funding UTXO would exercise it live.
- Process crash *during* signing or *during* building (only crash-after-submit was tested).
- Blockfrost provider (Koios only; the CLI supports Blockfrost but no key is configured in this environment).
- Monitor log file corruption / partial-line writes / concurrent appends from two processes (the JSONL log has no locking or fsync discipline — `appendEvent` is best-effort by design).
- Mesh's `awaitTransactionConfirmation` poll behaviour under a persistently throwing `fetchTxInfo` (only the timeout path was observed: it returns false rather than throwing).

## Reproduction

```bash
# Mock / fault-injection (no network; ~3 min, mostly the 75 s S6c wait):
node security/stress/rt04-mock.mjs
# Expected: PASS 15, FINDING 14, FAIL 0. Full rows: rt04-log-2026-11-30.jsonl

# Live (one disposable Preprod wallet; ~10 min incl. confirmations):
node security/stress/rt04-live.mjs
# Spawns rt04-crash-child.mjs, SIGKILLs it, reconciles via rt04-reconcile.mjs,
# then recovers. If the recover step hits contention, re-run:
node security/stress/rt04-recover-retry.mjs
```

## Recommended next steps (NOT applied — fix phase is separate, per mission rules)

1. **R4-01 (HIGH):** extend the `previewAndSubmit` fallback window (60 s → 180 s, matching the submit budget and the observed ~75 s Koios tip lag) and, on confirmation timeout, record an explicit `tx_unknown` / `spend_unknown` monitor event instead of `rejected_chain` — and re-check the hash before declaring rejection.
2. **R4-02 (MEDIUM):** make `submitTxWithRetry` distinguish "duplicate" from "rejected": on a duplicate/mempool error, check the chain (`fetchTxInfo`) and return the hash when the tx landed instead of throwing.
3. **R4-03 (MEDIUM):** distinguish "provider returned empty" from "wallet uninitialised" — e.g. verify the provider is alive (fetch the tip or a known-funded address) before concluding the wallet is missing, and surface the empty-read as a provider warning rather than a "not found" error.
4. **R4-04 (MEDIUM):** add a staleness signal to reads — compare the UTXO set against the current tip/slot, or re-read before building high-value transactions.
5. **R4-05 (MEDIUM):** add 429 and 500 to the submit retry list (`isRetryableSubmitError`), matching the read side's any-throw retry.
6. **R4-06 (MEDIUM):** make the monitor idempotent and monotonic — dedup by txHash, ignore `state_changed` events with a nonce ≤ the recorded one, ignore events older than the latest `observedAt` for `lastSpendAt`/`frozen`, scope `confirmedWindowSpendLovelace` to the actual window (needs the window start), keep snapshot counters outside the evicting ring buffer, and add an explicit "unknown" bucket for submitted-but-unresolved txs.
7. **R4-07 (MEDIUM):** write a durable "submitted, awaiting confirmation" journal entry (tx hash + bytes hash) *before* returning from submission, so a restarted process can reconcile without out-of-band records; `wallet status` should list unresolved submitted txs.
8. **R4-08 (INFO):** for multi-client operation, reserve UTXOs per client (or fund each client a dedicated collateral UTXO) and match contention retries on the full validation-error family (`BadInputsUTxO`, `InsufficientCollateral`, `NoCollateralInputs`), not just the `BadInputsUTxO` string.

No fixes were applied in this phase, per the mission rules.
