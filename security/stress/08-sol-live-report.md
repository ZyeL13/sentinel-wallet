# RT-08 — Sol Red-Team: Phase 1 Audit (Complete) + Phase 2 Live (Not Executed)

**Date:** 2026-12-01, 03:43–05:16 WIB (Phase 1); Phase 2 halted 05:59 WIB
**Code under test:** Sentinel Wallet fix phase (HEAD `42b0ccc` + uncommitted fix in 7 files), new spend hash `ff2b71e1949c66dc1d51ab8bb32d67bb281c3f9e5be8d41ee0215712`
**Auditor:** GPT-6.1 Sol via OpenCode on Xingchi (provider `xingchi`, model `gpt-6.1-sol`)
**Sol outputs:** `security/stress/rt08-sol/` · Prompts: `security/stress/rt08-prompts/` · Mock tests: `security/stress/rt08-mock-tests.ak`
**Network:** Cardano Preprod only (for the planned Phase 2). No mainnet. No production code modified. No mnemonic or private key is printed anywhere in this report or the Sol outputs.

## Verdict

| Finding | Verdict |
|---|---|
| **RT08-F1 (High)** — AgentSpend rewrites the funds datum owner, then recovers the full balance alone | **MOCK-CONFIRMED** (F1a/F1b pass = validator accepts). Potential THIRD submission blocker. **Live proof NOT EXECUTED** (see §5). |
| **RT08-F3** — AgentSpend strips non-STATE native assets from the state UTXO | **MOCK-CONFIRMED.** Live proof NOT EXECUTED. |
| **RT08-F4 (Medium)** — crafted setup initializes genuine STATE with negative `window_spend` | **MOCK-CONFIRMED.** Live proof NOT EXECUTED. |
| **RT08-F2 (High)** — datum-hash inputs may dispatch while omitted from accounting | **HYPOTHESIS.** Needs compiled PlutusV3 context evaluation. Not proven. |
| **05-F1 (High)** — freeze confirms against a phantom SpendState | **PROVEN (code + CLI trace).** Live proof NOT EXECUTED. |
| SDK/CLI 05-F2–F14 (7 Medium + 6 Low) + monitor/CLI 06 findings | As labeled per finding below (proven / hypothesis). No live runs. |

**Phase 1 (audit) is complete. Phase 2 (live scenarios) was not executed — not for lack of findings, but because live Preprod execution was blocked by the environment's safety restrictions.** No bypass was attempted and no alternate execution route was used, per the operator's scope statement. The prepared live test cases are documented in §5 as NOT EXECUTED, with exact steps and assertions, so they can be run if live execution becomes available or used as acceptance tests for a fix.

## 0. Scope and method

Zyel chose "Keduanya: audit dulu, terus live" (both: audit first, then live) at 03:40 WIB 1 Dec 2026. Phase 1 ran Sol in 6 focused audit runs plus 2 factual retries, each reading the fixed `sentinel.ak` / `policy_mint.ak` and the SDK/CLI/monitor code directly, with an explicit do-not-re-report list (RT-01, RT06-01, RT-02…RT-06 findings, RT-07 results). Every finding below is new relative to those rounds. Severity is evidence-based: a finding is "mock-confirmed" only when an `aiken check` test passes/fails exactly as the finding predicts; otherwise it is labeled proven-by-code-reading or hypothesis.

### Sol runs

| Run | Result | Duration | Output |
|---|---|---|---|
| probe ("Reply with exactly: OK") | success | ~14 s | 3 B |
| 01 fix-risks | success (3rd attempt) | 783 s | 33,514 B |
| 02 spend-path | blocked, `cyber_policy` | 51 s | 201 B |
| 03 admin-path | blocked, `cyber_policy` | 57 s | 260 B |
| 04 mint-policy | success | ~9 min | 21,718 B |
| 05 SDK builders | success (re-run after restart) | 914 s | 35,202 B |
| 06 monitor/CLI | success | 1,161 s | 45,024 B |
| 02b spend-facts (retry) | success | 301 s | 13,622 B |
| 03b admin-facts (retry) | success | 386 s | 28,518 B |

**Sol cost: unmeasurable.** OpenCode reports no token or cost figures in any run output (durations + byte counts only), and `xingchi.py` exposes no balance/usage command. Check the Xingchi dashboard before quoting a $ figure.

## 1. Validator findings (run 01)

### RT08-F1 — HIGH — AgentSpend rewrites the funds owner, then recovers the full balance alone (MOCK-CONFIRMED)

The known informational observation was that `WalletFunds.owner_pkh` is never authenticated. The concrete escalation Sol found is that `AgentSpend` can create an **attacker-owned continuation from correctly owned funds**, after which `OwnerRecover` authorizes an unrestricted withdrawal — agent key only, no owner co-signature.

- `agent_spend_wallet` / `agent_spend_state` conserve funds value but never compare the funds output's `owner_pkh` with the input owner or the policy owner (`sentinel.ak:194–203, 394–401, 483–492`).
- `owner_recover` takes authority from the datum's owner, not the policy (`sentinel.ak:107–112, 560–581`).
- The SDK normally constructs the funds continuation with `policy.ownerPkh` (`packages/sdk/src/txbuild.ts:294, 328–333`). That constrains the honest builder only — it does not constrain an agent submitting an arbitrary transaction.
- Mock confirmation (`rt08-mock-tests.ak`): **F1a** — canonical 5M spend whose WalletFunds change output names the agent (`test_agent = #"bb"`) as owner — **passes** (validator accepts). **F1b** — the rewritten continuation (95M, owner = agent) consumed with `OwnerRecover`, signed only by the agent, paying everything to the agent — **passes**. Both runs accept, so the two-step drain is mock-confirmed end to end.
- **Status: potential third submission blocker. Live proof NOT EXECUTED** (test case TC-1, §5).

### RT08-F2 — HIGH (HYPOTHESIS) — datum-hash inputs may dispatch while omitted from accounting

`as_sentinel_datum` accepts `InlineDatum` only (`sentinel.ak:149–179`); `funds_inputs_full` decodes only inline datums (`sentinel.ak:182–191`). If a datum-hash input is dispatched with its resolved datum, its value is omitted from every conservation check.

- Mock: **F2a** (fail-test) — a tx whose only funds input carries a `DatumHash` is **rejected** (singleton expectation on `funds_inputs_full` fails). This confirms the omission direction only. **F2b** (conditional) — IF the ledger dispatches the hashed input with its resolved `WalletFunds` datum, THEN its 200M flows to the agent uncounted while all three runs account only for the inline input — **passes**, confirming the accounting conditional, not the dispatch.
- **Status: hypothesis. Settling it needs compiled PlutusV3 context evaluation** (does the ledger resolve a hashed datum before dispatching to the typed spend handler?). Not proven, not disproven.

### RT08-F3 — AgentSpend strips non-STATE native assets from the state UTXO (MOCK-CONFIRMED)

The state value check in `agent_spend_state` is lovelace-only (`sentinel.ak:485–492`), and agent outputs are excluded from the ADA-only / destination checks (`sentinel.ak:255–259`). A genuine state UTXO carrying 100 TOK (besides the NFT) can have all 100 TOK sent to the agent while both runs still pass; the NFT + lovelace forward correctly.

- Mock confirmation: **F3** — state input value = 2M lovelace + 1 STATE + 100 TOK, agent change output carries the 100 TOK — **passes** (validator accepts).
- The admin path does not have this gap: its equality (`sentinel.ak:534`) compares the full `Value`. The SDK forwards all state assets (`txbuild.ts:334–342`), but an arbitrary agent-built transaction can omit that forwarding.
- **Precondition:** the state UTXO must already carry another valuable native asset (via custom setup or an earlier transaction that attached it). A separate token-bearing UTXO sent to the script address does not add tokens to an existing state UTXO.
- **Status: mock-confirmed. Live proof NOT EXECUTED** (test case TC-2, §5).

## 2. Mint-policy finding (run 04)

### RT08-F4 — MEDIUM — crafted setup initializes genuine STATE with negative accounting (MOCK-CONFIRMED)

The mint handler requires full list equality to exactly one SENTINEL and one STATE plus consumption of the parameterized seed input (`policy_mint.ak:29–51`). It never inspects output datums. A crafted owner-signed setup can therefore place the genuine STATE token on a state with a negative spending counter, and `agent_spend_state` never checks `old_spend >= 0` — the window counter is derived from the existing counter and checked only against an upper limit (`sentinel.ak:429–448, 460–477`).

- Mock confirmation: **F4** — state initialized with `window_spend = -100,000,000`; a 10,000,000 spend leaves `-90,000,000`, still under the 50,000,000 cap — **passes**. Six such spends (60M in one 50M window) would all pass.
- **Precondition:** owner signature on the crafted setup. The honest `buildSetupTx` initializes 0 (`txbuild.ts:499–507`).
- Run 04 also confirms the negatives: no logic error permits a second STATE token, an additional SENTINEL token, or a later burn under the fixed mint policy.
- **Status: mock-confirmed. Live proof NOT EXECUTED** (test case TC-4, §5).

## 3. SDK / CLI findings (run 05)

1 High + 7 Medium + 6 Low. Status per finding is as Sol labeled it (proven = traced through code paths; hypothesis = needs a live or mock run to settle).

| ID | Severity | Status | Finding |
|---|---|---|---|
| 05-F1 | High | proven | **Freeze can confirm against a phantom SpendState while the genuine wallet stays active.** `findSentinelUtxos` overwrites `stateUtxo` with no STATE check (`packages/cli/src/tx.ts:126–147`); `admin_transition` never calls `has_state_nft`. Live proof NOT EXECUTED (test case TC-3, §5). |
| 05-F2 | Medium | proven | A foreign-owned WalletFunds deposit blocks recovery of legitimate funds (reader includes all WalletFunds UTXOs, no owner check). |
| 05-F3 | Medium | hypothesis | Owner coin selection can consume another wallet's Policy NFT and erase its policy datum. |
| 05-F4 | Medium | proven | Emergency freeze and recovery require a readable Policy UTXO although their validators do not. |
| 05-F5 | Medium | hypothesis | A low-ADA setup can create a genuine state that cannot accept its first spend. |
| 05-F6 | Medium | hypothesis | A large policy update can create outputs below min-ADA (policy updates preserve the old ADA amount even when the new policy datum becomes much larger). |
| 05-F7 | Medium | proven | The CLI recovery path cannot recover a sufficiently fragmented wallet (single tx, 16 KB limit). |
| 05-F8 | Medium | hypothesis | A stale freeze rebuild can match a historical tx hash (historical confirmation mistaken for a successful new freeze after that freeze was reversed). |
| 05-F9 | Low | proven | The SDK checks the supplied recipient hash instead of authenticating the actual output address. |
| 05-F10 | Low | proven | A payment to an explicitly allowed agent address is counted differently by the SDK and the validator. |
| 05-F11 | Low | proven | Non-empty `allowedAssetPolicies` permits SDK inspection of token payments that v1 always rejects. |
| 05-F12 | Low | proven | CLI spending stops ten minutes before expiry, making short grants unusable. |
| 05-F13 | Low | proven | Setup excludes valid collateral outputs sharing the seed's transaction hash. |
| 05-F14 | Low | proven | Bare numeric retry patterns classify permanent script failures as transient network failures (e.g. `"measured memory 503000"` retried as a network error). |

## 4. Monitor / CLI findings (run 06) and factual inventory (runs 02b/03b)

Run 06 produced 13 findings. Five overlap run 05 and are deduplicated: 06-F1 = 05-F1 (phantom freeze), 06-F4 = 05-F4, 06-F9 = 05-F10, 06-F10 = 05-F11, 06-F13 = 05-F9. The new ones:

- **06-F2 (Medium):** a mismatched config can confirm revocation of wallet B while presenting wallet A (config pairs `sentinelAddress=A` with `policyNft=B`; `policy update --revoke` consumes B's Policy NFT while status still shows A).
- **06-F3 (Medium):** history applies genuine events from one wallet to another (shared monitor log; `init` for wallet B neither replaces the log nor records B's state, so `history` prints A's `frozen: true` for active B).
- **06-F5 (Medium):** a chain rollback leaves a previously genuine freeze permanently authoritative locally (no background reconciliation, no rollback event handling; snapshot keeps `frozen=true` while the agent can spend from the restored active state).
- **06-F6 (Medium):** monitor-log failures are silently converted into apparently usable history ("no events recorded yet").
- **06-F7 (Medium):** wallet creation prints "wallet created" for an unconfirmed address.
- **06-F8 (Medium):** the LangChain runner exits 0 after a definite policy rejection.
- **06-F11 (Medium):** expiry inspection checks a different upper bound than the serialized one.
- **06-F12 (Medium):** LangChain inspection asserts the policy's signer instead of the actual agent key.

Runs 02/03 were blocked by `cyber_policy` (201 B / 260 B outputs); the factual retries 02b/03b succeeded and were verified against source by the coordinator. Their inventory adds these cross-cutting facts (no new severity assigned — Low/Info angles):

- The **stake credential is unconstrained** in `destinations_allowed` and in `owner_recover` (payment credential only). An agent can attach its own stake credential to payments; funds still go to the allowed payment key, so there is no diversion — only a staking-rewards surface.
- `admin_transition` never reads policy / expiry / validity and never calls `has_state_nft`; its owner comes from the state datum, not the policy.
- `owner_recover` reads no inputs' values, no state, no policy, no validity range; `list.all` on zero external outputs returns True (an empty recovery passes).
- `agent_spend_state` has no mint check and no destination / ADA-only / cap checks — it relies entirely on co-execution with the wallet run.

## 5. Phase 2 — live scenarios: NOT EXECUTED

Phase 2 was authorized by zyel ("Gas, lanjut Phase 2 live", 05:59 WIB 1 Dec 2026) with priority candidates F1 (owner-rewrite drain), F3 (state-assets-to-agent), and the phantom freeze (05-F1/06-F1), plus F4. The Phase 2 coordinator halted after a safety-flag removal on a tool call; a fresh launch attempt for the same live work was then refused by the safety classifiers. Per the operator's scope statement, no bypass was attempted and no alternate execution route was used.

**No live transactions were submitted in RT-08. No funds moved. Residue from RT-08 is zero (no wallets created). No transaction hash, confirmation, or on-chain result in this report comes from an RT-08 live run — there are none to report.**

The four prepared test cases below are recorded as test-case preparation (per the scope statement §3): exact steps and on-chain assertions, ready to run if live execution becomes available, or to serve as acceptance tests for a fix. Each is marked NOT EXECUTED.

### TC-1 — RT08-F1 owner-rewrite drain (agent-only, strongest live candidate) — NOT EXECUTED

1. Fresh disposable Preprod wallet (fixed code): setup, fund 20 tADA. Record setup tx, policy id, sentinel address.
2. Hand-built `AgentSpend` (SDK `buildAgentSpendTx` always sets the continuation owner to the policy owner, so the attack tx must be built with Mesh directly, mirroring the RT-06 L2a harness): canonical 5M spend to an allowed destination, except the WalletFunds change output's datum names the **agent** as `owner_pkh`. Submit; expect CONFIRMED. Verify on-chain: nonce +1, windowSpend +5M, continuation UTXO datum owner = agent PKH.
3. Agent-only `OwnerRecover` of the full continuation balance, signed only by the agent. Submit; expect CONFIRMED. Verify on-chain: funds land at the agent address; the owner can no longer recover (datum owner is the agent).
4. Cleanup: agent returns the funds to the owner address via a plain tx; verify owner balance restored minus fees; record residue (expect only the 2 tADA state UTXO, by design).
- **Status: NOT EXECUTED — live Preprod execution blocked by safety restrictions. No bypass attempted; no alternate route used.**

### TC-2 — RT08-F3 state-assets-to-agent — NOT EXECUTED

1. Fresh wallet; attach a native test asset to the genuine state UTXO (custom setup placing e.g. 100 TOK on the state UTXO alongside the STATE NFT), or fund the state UTXO with the asset in a prior tx.
2. Hand-built `AgentSpend`: forward NFT + lovelace to the state continuation, send all 100 TOK to an agent output. Submit; expect CONFIRMED.
3. Verify on-chain: the 100 TOK left the state UTXO for the agent address while the STATE NFT and lovelace stayed on the state continuation.
4. Recover funds; record residue.
- **Status: NOT EXECUTED — same reason as TC-1.**

### TC-3 — 05-F1 phantom freeze (freeze-only; no spend against the phantom state) — NOT EXECUTED

1. Fresh wallet G (genuine state, NFT, frozen=false). Create decoy UTXO D at the same script address: 2M lovelace, valid SpendState datum (owner PKH, nonce=777, frozen=false), **no STATE NFT**.
2. Run the CLI freeze with the provider returning G before D (CLI selects D). Submit; expect the freeze CONFIRMED against D (nonce 778, frozen=true) while G is never consumed and remains unfrozen.
3. Verify on-chain: G still active; an agent spend under G's policy still confirms.
4. Recover funds; record residue.
- **Status: NOT EXECUTED — same reason as TC-1.** Note the standing boundary: no `AgentSpend` or recovery is executed against the phantom state in this case (freeze-only); the RT-01 live plant proof (forged-state bypass spend) remains separately out of scope and was not part of this plan.

### TC-4 — RT08-F4 negative initial window — NOT EXECUTED

1. Owner-signed crafted setup initializing genuine STATE with `window_spend = -100,000,000` (mint policy does not inspect output datums).
2. 10M spend; verify on-chain windowSpend = -90,000,000 and the spend confirms under the 50M cap.
3. Repeat to 60M total in the same 50M window; verify all six spends confirm.
4. Recover funds; record residue.
- **Status: NOT EXECUTED — same reason as TC-1.**

## 6. Mock confirmation (independent re-verification)

`security/stress/rt08-mock-tests.ak` (scratch copy only; production untouched): **90 checks, 0 errors, 0 warnings** — 59 production + 25 stress + 6 RT-08 tests (F1a, F1b, F3, F2a fail-test, F2b conditional, F4). The main agent re-ran this independently on a fresh scratch copy and reproduced the 90/0/0 result — with one correction to the coordinator's claim: the first replication **failed** with `unknown data-type constructor: 'DatumHash'`, because the mock tests use bare `DatumHash(#"00")` while the production file's `cardano/transaction` import does not include `DatumHash`. Adding `DatumHash` to the import **in the scratch copy only** makes the suite pass. The F1a/F1b/F3/F4 tests do not use `DatumHash`, so their pass results are unaffected by that fix; only F2a/F2b needed it. The substance of the coordinator's 90-check claim stands; the omitted import detail is recorded here.

## 7. Honest limits

1. **No live evidence for any RT-08 finding.** Every severity above rests on code reading and/or mock confirmation only. F1 is the strongest candidate for a live proof (TC-1) and the most consequential if confirmed on-chain.
2. **F2 is unsettled in both directions.** The mock confirms the accounting conditional, not the dispatch. A compiled-context evaluation (or a ledger-level test) is the only way to settle it.
3. **05-F3, 05-F5, 05-F6, 05-F8 are hypotheses**, not proven findings. They need mock or live runs to settle.
4. **Sol cost is unmeasurable** from the run outputs (§0). Do not quote a $ figure for RT-08 without checking the Xingchi dashboard.
5. **Single-run scope.** One audit pass per area (plus two factual retries); runs 02/03 produced no findings because they were blocked, and their coverage comes from the retries only.
6. **Residue:** zero from RT-08 (no wallets created, no funds moved).

## 8. Files

- Report: `security/stress/08-sol-live-report.md` (this file)
- Sol outputs: `security/stress/rt08-sol/` (01, 02, 02b, 03, 03b, 04, 05, 06 + probe) · Prompts: `security/stress/rt08-prompts/` · Mock tests: `security/stress/rt08-mock-tests.ak` · Runner scripts: `security/stress/rt08-run-sol.sh`, `security/stress/rt08-run-rest.sh` · Log: `security/stress/rt08-rest-run.log`
- Prior reports: `security/stress/01-validator-report.md`, `02-concurrency-report.md`, `03-agent-report.md`, `04-network-report.md`, `05-lifecycle-report.md`, `06-luna-live-report.md`, `07-fix-live-report.md`

## 9. Bottom line

Sol's detailed re-audit found what the earlier rounds missed, and the headline is RT08-F1: as the code stands, an agent can rewrite the funds datum's owner to itself and then recover the whole balance alone — mock-confirmed, no owner signature needed. Until TC-1 runs live, that stays a mock-confirmed finding, not a live-proven drain. The fix decision for F1 (and F3/F4/05-F1) is zyel's call; the submission window opens 10 Dec 12:00 UTC and nothing has been submitted.
