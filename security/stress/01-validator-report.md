# RED TEAM 01 — Plutus V3 Validator Stress Test

**Project:** Sentinel Wallet (Cardano DevX hackathon entry)
**Date:** 2026-11-30
**Auditor:** yè (red-team phase, commissioned by zyel)
**Target under test:** `contracts/validators/sentinel.ak` (1,519 lines incl. tests) and `contracts/validators/policy_mint.ak` (123 lines), validator v3
**Spend validator hash:** `a501cc8e2560bbd3b4decf2aca8f6487124e816591228548d4f95571`
**Repo state:** git commit `42b0ccc`, tree clean before this audit
**Tooling:** Aiken v1.1.24, `aiken check`

## Mission rules (as commissioned)

- Find logical vulnerabilities, policy bypasses, accounting errors, and unexpected validator acceptance.
- Do NOT fix code during this phase. Do not modify production code. Do not alter validator behavior.
- Do not use mainnet. Do not expose or print mnemonic/private keys. Preserve all existing tests.
- Severity must be evidence-based. Do not invent vulnerabilities.
- The objective is to break the validator, not praise it.

**Compliance:** no production file was modified. All adversarial testing happened in a scratch copy (`/tmp/stress-contracts/`), and the 24 stress tests are preserved at `security/stress/stress_tests.ak` for reproduction. No mainnet transaction was built or submitted. No live on-chain proof was performed (see "What remains untested"). No keys were printed or exposed.

## Method

1. **Full read of both validators** and the relevant stdlib semantics (`aiken/interval.ak`: `is_entirely_before` — Finite upper bound `hi` is inclusive against the point (`hi <= point`); PositiveInfinity → False, NegativeInfinity → True; Aiken's `between(a, b)` is closed on both ends).
2. **24 adversarial mock tests** appended to a scratch copy of `sentinel.ak`. These call the validator's private handlers (`spend`, `agent_spend_wallet`, `agent_spend_state`, `admin_transition`) directly with hand-built `Transaction`s — possible only inside the same module, which is why the tests live outside production. The validator logic in the scratch copy is byte-identical to production.
3. **Result: 81 checks, 0 errors, 0 warnings** (57 original + 24 stress). Every prediction below was confirmed by a passing test, not by reading alone. Plain `test` = the validator ACCEPTS the transaction (attack succeeds). `test ... fail` = the validator REJECTS it (defence holds).

## Verdict

**One Critical finding (RT-01):** the rolling-window cap — the wallet's primary loss bound — can be reset at will by any agent, because the validator accepts any UTXO at the script address carrying a `SpendState` datum as "the" state. The wallet's accounting lives entirely in a datum the attacker writes themselves. This is the single most important result of this audit and it should block submission until fixed (a state NFT or lineage check is the standard fix; see RT-01).

**One Medium finding (RT-02):** the cooldown is measured against the validity lower bound, which the transaction author chooses, so it can be bypassed with zero real elapsed time.

**One Low finding (RT-03):** freeze/unfreeze does not conserve the state UTXO's lovelace.

**Four Informational findings (RT-04 – RT-07):** a defence-in-depth gap (datum owner never checked against the policy), a load-bearing co-execution coupling, unsanitised policy fields, and zero-amount spends advancing state.

**Defences that held under adversarial testing:** expiry (whole-interval check), mixed redeemers, nonce/replay, exactly-one input/output counts, destination allow-list, max_tx cap, ADA-only outputs, mint-zero, token conservation, and the one-shot mint policy.

---

## Finding RT-01 — CRITICAL — Forged SpendState UTXO resets the window cap, cooldown, and nonce

**Vulnerable function/branch:** `spend` dispatch → `agent_spend_state` (and its partner `agent_spend_wallet`). The state run checks `expect exactly_one_state_input` / `expect exactly_one_state_output` and then trusts the *contents* of whatever `SpendState` datum it is handed. There is no check that the consumed state UTXO is the wallet's genuine state: no state NFT, no lineage/continuity check, no comparison of the datum's `owner_pkh` against `policy.owner_pkh`.

**Preconditions:**
- The attacker is (or has compromised) the authorised agent — the spend still requires the agent's signature (`tx.extra_signatories` must contain `policy.agent_pkh`). This is a **policy-bypass / accounting** finding, not an unauthenticated theft: a stranger without the agent key cannot spend. But the whole point of Sentinel is to bound what a *rogue or compromised agent* can do, and that bound is what breaks.
- The wallet is funded (any balance).
- ~2 ADA of the attacker's own funds to plant the forged state (becomes the new state UTXO's value — see "why it matters" for cost).

**Attack transaction structure (two transactions):**

1. **Plant.** A plain transfer — no script runs on UTXO creation, so nothing can stop it — sending 2,000,000 lovelace to the sentinel script address with an inline datum:
   ```
   SpendState {
     owner_pkh: <policy owner pkh — public, readable from the Policy UTXO datum>,
     last_spend_ms: 0,          // "never spent" → cooldown skipped entirely
     window_start_ms: <now>,
     window_spend: 0,
     nonce: 999,
     frozen: false,
   }
   ```
   This forged state is structurally indistinguishable from a genuine initial state (the SDK's own setup writes `lastSpendMs: 0`, `windowSpend: 0`, `nonce: 0`).
2. **Spend.** Inputs: the real `WalletFunds` UTXO (redeemer `AgentSpend`) + the **forged** state UTXO (redeemer `AgentSpend`). Reference input: the Policy NFT UTXO. Extra signatory: the agent. Outputs: `max_tx_lovelace` to an allow-listed destination, the funds change back to the script address (with the `WalletFunds` datum), and the new state UTXO (nonce 1000, `window_spend = this spend`). The real state UTXO is never consumed and stays on chain untouched.

Repeat with a fresh plant per spend (or per window): each plant costs ~2 ADA locked + fees and buys one more `max_tx` spend with no window accumulation. A full drain of a funded wallet costs roughly 2 ADA per `max_tx` chunk.

**Expected behaviour:** the spend is rejected — the consumed state is not the wallet's real state, so the window accounting is meaningless.

**Actual behaviour:** the spend is **accepted**. Mock evidence:
- `stress_planted_state_accepted` — spend against the forged state (nonce 999, `last_spend_ms` 0, `window_spend` 0) passes both runs.
- Control: `stress_window_cap_blocks_honest_state` — the *same* 5,000,000-lovelace spend against the honest state (46,000,000 already spent, 50,000,000 cap → 51,000,000) is **rejected**. The plant flips the verdict.

**Why it matters:** the rolling-window cap is Sentinel's loss bound for a rogue agent. RT-01 makes it voluntary: the agent chooses which accounting ledger the validator reads. Combined with RT-02 (cooldown bypass) the drain is instant — no waiting at all. The setup's genuine initial state is indistinguishable from a plant, so there is no "detect the forgery" heuristic available at the validator level; the fix must be structural (state NFT, or lineage binding the state UTXO to the policy mint).

**Minimal reproducible test case:** `stress_planted_state_accepted` in `security/stress/stress_tests.ak` (with its control `stress_window_cap_blocks_honest_state`). Reproduction steps are in "Reproduction" below.

**Status: PROVEN** at validator-logic level — the mock executes the real handler code against the forged datum and accepts. **Live on-chain proof NOT performed** (see "What remains untested").

---

## Finding RT-02 — MEDIUM — Cooldown bypass via a backdated validity lower bound

**Vulnerable function/branch:** `agent_spend_state`, `cooldown_ok = old_last == 0 || lb >= old_last + cooldown_ms`, where `lb = validity_lower_ms(tx)`. The validator's only clock is the transaction's validity lower bound, which the transaction author chooses.

**Preconditions:** agent key. A previous spend must have recorded a `last_spend_ms` (or the attacker uses a plant, RT-01, with `last_spend_ms` chosen freely).

**Attack transaction structure:**
- Spend #1 is built with `invalidBefore` set to `T - 3,600,000` (one hour in the past). The ledger only requires execution to fall inside `[lb, ub]` — it does not require `lb` to be recent — so this transaction is valid and records `last_spend_ms = T - 3,600,000`.
- Spend #2 is built seconds later with `invalidBefore = T`. The check `T >= (T - 3,600,000) + 3,600,000` passes with zero real elapsed time.

**Expected behaviour:** the cooldown measures real elapsed time between spends (or at least time the ledger can vouch for).

**Actual behaviour:** the cooldown passes. Mock evidence:
- `stress_cooldown_backdated_lb_passes` — `old_last = T - 3,600,000`, `lb = T` passes the 1-hour cooldown.
- Control: `stress_cooldown_honest_lb_fails` — a second spend 1 second after the first, with an honest `lb`, is **rejected**.

**Why it matters:** standalone, the impact is bounded by the window cap (it only accelerates reaching the cap). Combined with RT-01 it makes the drain instant. The window rollover cannot be gamed the same way — backdating only *avoids* a rollover, which keeps the cap binding, so this is a cooldown-only issue.

**Minimal reproducible test case:** `stress_cooldown_backdated_lb_passes` (with control `stress_cooldown_honest_lb_fails`).

**Status: PROVEN** (mock).

---

## Finding RT-03 — LOW — `admin_transition` does not conserve the state UTXO's lovelace

**Vulnerable function/branch:** `admin_transition` (OwnerFreeze / OwnerUnfreeze). It requires a `SpendState` datum, the owner signature from the datum's `owner_pkh`, a direction flip, all other fields preserved, and `nonce + 1` — but it never checks the state output's lovelace. (The agent-spend state run *does* conserve state lovelace; the admin run is the gap.)

**Preconditions:** owner key (for the real state), or the attacker-as-owner key for a forged lineage (via RT-01 + RT-04).

**Attack transaction structure:** a freeze transaction that consumes the 2,000,000-lovelace state UTXO and recreates it with 1,000,000 lovelace, datum otherwise identical (frozen flipped, nonce + 1). The 1,000,000 lovelace difference leaves the script address as extra output value to the fee payer / change.

**Expected behaviour:** rejected — the state UTXO's value is conserved across admin transitions, as it is across agent spends.

**Actual behaviour:** **accepted**. Mock evidence: `stress_freeze_shrinks_state_value_passes`.

**Why it matters:** the real state's value can only be shrunk by the owner, so on the real lineage this is owner self-harm (shrinking it below min-ADA would brick future spends). On a forged lineage it lets the attacker recover part of the RT-01 plant cost. Either way it is an accounting inconsistency between the two state-transition paths, and the asymmetry is exactly the kind of thing that bites when a future change touches one path and not the other.

**Minimal reproducible test case:** `stress_freeze_shrinks_state_value_passes`.

**Status: PROVEN** (mock).

---

## Finding RT-04 — INFORMATIONAL — Datum `owner_pkh` is never authenticated against the policy

**Vulnerable function/branch:** all of them.
- `agent_spend_state` requires `new_owner == old_owner` (continuity) but never `old_owner == policy.owner_pkh`.
- `agent_spend_wallet` never reads the funds datum's `owner_pkh` at all.
- `owner_recover` trusts the funds datum's `owner_pkh` (requires it in `extra_signatories` and all external outputs to pay it) and never reads the policy.
- `admin_transition` takes the owner from the *datum*, deliberately not consulting the policy reference.

**Preconditions:** ability to create a UTXO at the script address with an arbitrary datum (anyone — a plain transfer).

**Attack transaction structure:** a spend whose state and funds UTXOs carry a stranger's `owner_pkh` in their datums (all other fields honest). The validator accepts it.

**Expected behaviour:** (defence-in-depth) the validator refuses to act on a datum whose owner is not the policy's owner.

**Actual behaviour:** **accepted**. Mock evidence: `stress_state_owner_not_policy_owner_passes`, `stress_funds_owner_not_policy_owner_passes`.

**Why it matters:** no direct fund loss by itself today — datums are immutable once on chain, and the real funds/state datums carry the real owner, so the attacker cannot rewrite the *real* wallet's owner. But it is what lets a forged state carry attacker-as-owner, which gives the attacker admin rights over the forged lineage (freeze/unfreeze it at will), and it is a divergence from the SDK: the SDK's off-chain `inspectAgentSpend` **does** reject a state whose owner differs from the policy owner (`"spending state owner does not match policy owner"`). Off-chain and on-chain disagree, so a spend the SDK calls invalid is one the chain would accept — the validator is the boundary, and the boundary is the weaker of the two.

**Minimal reproducible test case:** `stress_state_owner_not_policy_owner_passes`, `stress_funds_owner_not_policy_owner_passes`.

**Status: PROVEN** (mock). Severity Informational because there is no standalone loss path.

---

## Finding RT-05 — INFORMATIONAL — Destination, cap, mint, and ADA-only checks exist only in the wallet run

**Vulnerable function/branch:** `agent_spend_wallet` enforces the destination allow-list, `spend <= max_tx_lovelace`, ADA-only external outputs, and mint-zero. `agent_spend_state` enforces **none** of these — it checks the transition, the window, the cooldown, and conservation only.

**Preconditions:** none — this is a structural observation about where the checks live.

**Expected behaviour:** (defence-in-depth) each run enforces the full policy, or the co-execution coupling is documented as a load-bearing invariant.

**Actual behaviour:** the checks hold **only because each run forces the other input to exist** — a wallet-run spend requires exactly one state input, and a state-run spend requires exactly one funds input — so both always co-execute. The coupling was tested: all three mixed-redeemer attempts are rejected (`stress_mixed_redeemer_freeze_on_funds_fails`, `stress_mixed_redeemer_recover_on_funds_fails`, `stress_mixed_redeemer_freeze_on_state_fails`), and a spend with two state outputs is rejected (`stress_two_state_outputs_fail`).

**Why it matters:** the coupling is load-bearing and invisible. Any future change that lets a spend execute with only one run — a new redeemer, a refactored dispatch, a "state-only" admin action — silently drops the destination allow-list, the per-tx cap, the ADA-only rule, and the mint check. Document it as an invariant and, if the validator is ever refactored, re-test it.

**Status: PROVEN to hold in v3** (mock). No vulnerability in the current code — Informational.

---

## Finding RT-06 — INFORMATIONAL — Policy fields are not sanity-checked; a negative `window_ms` silently disables the window cap

**Vulnerable function/branch:** `agent_spend_state` rollover logic — `rolled = lb >= old_start + window_ms`. With `window_ms = -1`, every spend "rolls over" (any `lb` is `>= start - 1`), resetting the window to the current spend and never accumulating. The validator never sees policy creation, so it never validates the policy's fields.

**Preconditions:** the policy is written by the owner (the agent cannot change it — `policy_from_refs` reads the Policy NFT UTXO, and updating it requires the owner).

**Attack/policy structure:** a policy datum with `window_ms = -1` (or `cooldown_ms = -1`, which makes the cooldown trivially satisfied). Every spend then passes the window check.

**Expected behaviour:** (defence-in-depth) impossible policies are rejected, or the SDK/CLI refuses to create them.

**Actual behaviour:** **accepted**. Mock evidence: `stress_negative_window_policy_passes`.

**Why it matters:** owner-controlled, so this is not an agent attack — it is a footgun. An owner typo or a compromised owner key could silently disable the controls the owner thinks are protecting them. The fix belongs off-chain (SDK/CLI validation at setup/update), not in the validator.

**Minimal reproducible test case:** `stress_negative_window_policy_passes`.

**Status: PROVEN** (mock). Informational.

---

## Finding RT-07 — INFORMATIONAL — A zero-lovelace spend advances the state

**Vulnerable function/branch:** `agent_spend_state` / `agent_spend_wallet`. A spend of 0 lovelace, with no external payment outputs, passes both runs and advances `nonce` and `last_spend_ms` (and resets the window on rollover).

**Preconditions:** agent key.

**Expected behaviour:** (arguably) a spend that spends nothing is rejected as a no-op.

**Actual behaviour:** **accepted**. Mock evidence: `stress_zero_spend_advances_state_passes`. The SDK's inspection rejects it (`spendThisTx <= 0n`), so again off-chain and on-chain disagree — the chain is the weaker boundary.

**Why it matters:** no fund loss — it costs the attacker a fee and only moves the wallet's own bookkeeping. It can, however, be used to burn a nonce or to set `last_spend_ms` to a chosen time (see RT-02: a zero-spend is a cheap way to plant a backdated `last_spend_ms`).

**Minimal reproducible test case:** `stress_zero_spend_advances_state_passes`.

**Status: PROVEN** (mock). Informational.

---

## Defences that held (tested, no finding)

| Area | Evidence |
|---|---|
| **Expiry / validity boundaries** | Whole-interval check (`is_entirely_before`) is the correct pattern. `stress_expiry_backdated_lb_still_fails` — lower bound before expiry but upper bound after it → **rejected**. `stress_expiry_ub_equals_expiry_fails` — upper bound exactly equal to expiry → **rejected** in the mock (closed `between`); on the real ledger the upper bound is the invalid-hereafter slot start (exclusive), so execution is strictly before expiry either way — no bypass. `stress_expiry_unbounded_upper_fails`, `stress_validity_unbounded_lower_fails` (unbounded lower errors, fail-closed). The naive expiry-backdate bypass is **refuted**. |
| **Mixed redeemers** | All three mixed-redeemer attacks rejected (see RT-05). `admin_transition` demands a `SpendState` datum; the owner signature is required in every admin branch. |
| **Nonce / replay** | Exactly-one state input/output enforced; nonce must increment by exactly 1 in both runs (existing v3 tests). Replay is covered by the build phase's live tests (replay tx `348aa991…` rejected on chain) — not re-run here. |
| **State / funds UTXO uniqueness** | Exactly-one counts enforced on both inputs and outputs (`stress_two_state_outputs_fail`); the funds run requires exactly one funds input and exactly one funds output. |
| **ADA conservation** | Funds conservation (`output = input - spend`) enforced in the wallet run; state lovelace conserved in the state run (not in the admin run — RT-03). Existing v3 tests cover change/fee edge cases. |
| **Non-ADA conservation** | Non-ADA asset equality enforced in the wallet run; recovery returns non-ADA assets to the owner (existing v3 tests). |
| **Destination allow-list** | Enforced in the wallet run (existing tests); the state run's omission is the RT-05 coupling. |
| **Owner authorisation** | Freeze/unfreeze/recovery all require the owner signature (extra_signatories) — mixed-redeemer tests confirm a stranger's signature fails. |
| **Mint policy (one-shot NFT)** | `policy_mint.ak` reviewed: `seed_spent && exact_mint`, where `flatten(tx.mint) == [(policy_id, "SENTINEL", 1)]` exactly. The seed must be in `tx.inputs` — a reference-only seed fails (existing test). A seed offered only as collateral cannot satisfy the check: Aiken's `Transaction` type has no collateral field (verified by grep of the stdlib `cardano/transaction.ak`), so the check is fail-closed by construction. |
| **Integer overflow** | None possible — Plutus `Int` is unbounded, and conservation checks fail closed on negative results. Negative/zero/large values were tested via RT-06 (negative window), RT-07 (zero spend), and the exact-cap boundary tests. |
| **Boundary correctness** | Cooldown: `lb == old_last + cooldown` passes, one ms short fails. Rollover: `lb == start + window_ms` passes, one ms short fails. `spend == max_tx` passes. `window == max` (45M + 5M == 50M) passes. Expiry: upper bound one ms before expiry passes. |

## Scope coverage

All 12 commissioned areas were tested:

| # | Area | Verdict |
|---|---|---|
| 1 | max_tx cap | Holds (exact-boundary pass; plant bypasses it indirectly via RT-01) |
| 2 | Rolling window cap | **Broken — RT-01** |
| 3 | Cooldown | **Bypassable — RT-02** |
| 4 | Expiry / validity boundaries | Holds (backdate bypass refuted) |
| 5 | Nonce / replay | Holds |
| 6 | State UTXO uniqueness | Holds as a count; **contents unauthenticated — RT-01** |
| 7 | Funds UTXO uniqueness | Holds |
| 8 | ADA conservation | Holds (except admin state value — RT-03) |
| 9 | Non-ADA conservation | Holds |
| 10 | Destination allow-list | Holds (wallet run only — RT-05) |
| 11 | Owner authorisation | Holds (owner never checked vs policy — RT-04) |
| 12 | Mint policy / one-shot NFT | Holds |

## What remains untested

- **Live on-chain proof of RT-01 and RT-02.** A live Preprod proof (fresh wallet, honest spends to the cap, control rejection, plant, bypass spend, on-chain read-back) was prepared but **not executed** — stopped before any on-chain step. RT-01 and RT-02 therefore stand as **proven at validator-logic level** (the mock executes the real handler code), not as on-chain demonstrations. The plant-creation step itself (a plain transfer with an inline datum) is uncontroversial — nothing runs on UTXO creation — but the end-to-end bypass spend has not been submitted to a node.
- **Mint seed as collateral.** Not testable in the mock (no `Transaction.collateral` field in the stdlib); judged fail-closed by construction, not proven.
- **Mainnet.** Out of scope by mission rules; nothing was built or submitted there.
- **SDK / CLI off-chain enforcement.** Only the two divergences noted above (RT-04 state-owner check, RT-07 zero-spend) were observed in passing; a full SDK audit was out of scope.
- **Concurrency / freeze race, replay, and double-build on chain.** Covered by the build phase's live adversarial tests (freeze race, replay `348aa991…`, double-build A `e72bd14e…` — all failed on chain) and not re-run here.

## Reproduction

```bash
# 1. Copy the contracts (production untouched)
cp -r contracts/ /tmp/stress-contracts/

# 2. In the copy's validators/sentinel.ak, extend the interval import:
#    use aiken/interval.{after, before, is_entirely_before, ...}

# 3. Append the stress tests to the copy's validators/sentinel.ak
cat security/stress/stress_tests.ak >> /tmp/stress-contracts/validators/sentinel.ak

# 4. Run
cd /tmp/stress-contracts && aiken check
# Expected: 81 checks (57 original + 24 stress), 0 errors, 0 warnings.
```

The 24 stress tests and their verdicts:

| Test | Verdict | Finding |
|---|---|---|
| `stress_planted_state_accepted` | ACCEPTED | RT-01 |
| `stress_window_cap_blocks_honest_state` | REJECTED (control) | RT-01 |
| `stress_cooldown_backdated_lb_passes` | ACCEPTED | RT-02 |
| `stress_cooldown_honest_lb_fails` | REJECTED (control) | RT-02 |
| `stress_cooldown_exact_boundary_passes` | ACCEPTED (boundary) | — |
| `stress_cooldown_one_ms_short_fails` | REJECTED (boundary) | — |
| `stress_rollover_exact_boundary_passes` | ACCEPTED (boundary) | — |
| `stress_rollover_one_ms_short_fails` | REJECTED (boundary) | — |
| `stress_spend_exactly_max_tx_passes` | ACCEPTED (boundary) | — |
| `stress_window_exactly_max_passes` | ACCEPTED (boundary) | — |
| `stress_expiry_ub_one_ms_before_passes` | ACCEPTED (boundary) | — |
| `stress_expiry_backdated_lb_still_fails` | REJECTED | expiry holds |
| `stress_expiry_ub_equals_expiry_fails` | REJECTED (boundary) | expiry holds |
| `stress_expiry_unbounded_upper_fails` | REJECTED | expiry holds |
| `stress_validity_unbounded_lower_fails` | REJECTED | fail-closed |
| `stress_mixed_redeemer_freeze_on_funds_fails` | REJECTED | dispatch holds |
| `stress_mixed_redeemer_recover_on_funds_fails` | REJECTED | dispatch holds |
| `stress_mixed_redeemer_freeze_on_state_fails` | REJECTED | dispatch holds |
| `stress_two_state_outputs_fail` | REJECTED | uniqueness holds |
| `stress_freeze_shrinks_state_value_passes` | ACCEPTED | RT-03 |
| `stress_state_owner_not_policy_owner_passes` | ACCEPTED | RT-04 |
| `stress_funds_owner_not_policy_owner_passes` | ACCEPTED | RT-04 |
| `stress_zero_spend_advances_state_passes` | ACCEPTED | RT-07 |
| `stress_negative_window_policy_passes` | ACCEPTED | RT-06 |

## Recommended next steps (NOT applied — fix phase is separate, per mission rules)

1. **RT-01 (Critical):** bind the state UTXO to the policy — the standard fix is a state NFT minted once at setup and required (quantity == 1) on the state input, so a forged state cannot be substituted. Alternative: lineage-check the state input against the policy UTXO's datum history. Either way, re-run the full stress suite after the fix; `stress_planted_state_accepted` must flip to REJECTED.
2. **RT-02 (Medium):** do not trust `lb` as the spend time. Options: require the validity interval to be narrow and recent (e.g. `ub - lb` bounded and `ub` close to the current slot — the validator cannot read the current time, so this needs an oracle or a reference input carrying the tip), or move the cooldown to a monotonic on-chain clock (e.g. require a reference input whose datum pins the time). At minimum, document that the cooldown is a soft control.
3. **RT-03 (Low):** add state-lovelace conservation to `admin_transition`.
4. **RT-04 (Informational):** compare datum `owner_pkh` against `policy.owner_pkh` in every branch (or document why the policy reference is deliberately not consulted in admin transitions).
5. **RT-05 (Informational):** document the co-execution coupling as a load-bearing invariant; add a regression test for it.
6. **RT-06 (Informational):** validate policy fields in the SDK/CLI at setup and update (`window_ms > 0`, `cooldown_ms >= 0`, `max_window_spending >= max_tx_lovelace`).
7. **RT-07 (Informational):** reject zero-amount spends on chain to match the SDK.

No fixes were applied in this phase, per the mission rules.
