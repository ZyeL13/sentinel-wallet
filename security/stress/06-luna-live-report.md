# RED TEAM 06 — Luna Live Scenarios: final report

**Mission:** Luna (gpt-6-luna via Coarena) designs NEW live attack scenarios against
Sentinel Wallet; coordinator executes them on Cardano Preprod. Report only — no fixes.
**Date:** 2026-11-30. **Repo:** `~/workspace/sentinel-wallet/` (commit `42b0ccc`).
**Status:** COMPLETE. All runs executed, all funds recovered, no production code touched
(`git status` shows only `?? security/`).

## Verdict

| Severity | Count | IDs |
|---|---|---|
| HIGH | 1 | RT06-01 — mixed-redeemer accounting hole (window cap + cooldown bypass, live) |
| MEDIUM | 3 | RT06-02 (M1), RT06-03 (M3), RT06-04 (M4) — monitor-trust / duplicate-payment chains |
| LOW | 1 | RT06-05 — shared-collateral artifact blocked two scenario branches (infra, not validator) |
| INFO | 1 | RT06-06 — Run A log truncated mid-L2c; evidence recovered from chain |

**5 policy violations observed live** (2 validator-level, 3 application-level).
**0 policy violations** in the S4 freeze races (L1), the policy/expiry boundary tests (L3),
and the recovery races (S6b/c/d). RT-01 (forged state, mock-proven) remains the
submission blocker; RT06-01 is a second, independent blocker — a state-NFT fix for
RT-01 would NOT close it, because RT06-01 uses the genuine state UTXO.

**Luna cost: $0.0193** (5/5 design calls, gpt-6-luna, `custom.coarena-redteam` key),
verified against Coarena `GET /api/v1/requests` by request id (see §9). 7 of the 12
calls in the bound were never used — no Luna call was needed after the design phase.

---

## 1. RT06-01 (HIGH) — Mixed-redeemer tx: payment executes, accounting never runs

**One mechanism, two live proofs.** A transaction that carries the funds UTXO with
redeemer `AgentSpend` AND the state UTXO with redeemer `OwnerFreeze` executes the
payment through the wallet run while the state run applies only the freeze transition.
The payment is never added to `windowSpend` and never updates `lastSpendMs`.

### 1a. L2a — window-cap bypass (VIOLATION, proven live)

Wallet policy: `maxWindowSpending 5,000,000`, `windowMs 600,000` (10 min).
Window 1 = [2026-11-30T11:06:38Z, 11:16:38Z).

| Step | Tx | lb (from `invalid_before` slot) | On-chain result |
|---|---|---|---|
| Spend 1, 4M | `690d28f1deea38d94c81571dec93179cea1902a78bd0164b041533a552809c7b` | 1796037291000 (11:14:51Z) | CONFIRMED; nonce 1, windowSpend 4,000,000 |
| Mixed freeze spend, 2M | `068e6a4560beccaf32e9cf440537af4af3a7aa01682f59ba859121a15393ea62` | 1796037331000 (11:15:31Z) | CONFIRMED; nonce 2, frozen true, **windowSpend still 4,000,000** |

Final state datum, read independently from chain (`datum_info` on the surviving
state UTXO, hash `e33471c4…`):
`owner bff94c7c…, lastSpendMs 1796037291000, windowStartMs 1796036798242,
windowSpend 4000000, nonce 2, frozen TRUE`.

**6,000,000 lovelace left the wallet inside a 5,000,000 window while the state
reports 4,000,000.** Both spends' lower bounds fall inside window 1, so this is a
genuine per-window breach, not a rollover artifact. Recovery: 14M, `9a937865a7ed48…`.

### 1b. L2c — cooldown bypass (VIOLATION, proven live)

Wallet policy: `cooldownMs 600,000`, `maxWindowSpending 10,000,000`, `windowMs 600,000`.

| Step | Tx | lb | On-chain result |
|---|---|---|---|
| Spend 1, 1M | `e93a7240e97b8969398fb5f8f962939733579d10ca50559fe88b04bec3543afd` | L0 = 1796037515000 (11:18:35Z) | CONFIRMED; nonce 1, lastSpendMs L0 |
| Mixed freeze spend, 1M | `e5f4b6431f54e482d36ed572a3dc8c2eb91987980017660981480fbe43b2840e` | L1 = 1796037544000 (11:19:04Z) | CONFIRMED; nonce 2, frozen true, **lastSpendMs still L0** |
| Unfreeze | `4149e8742662ffef9e66e7b20ffbed23a7c3609d9ddb7670db835b70d35cf058` | — | CONFIRMED; nonce 3, frozen false, lastSpendMs still L0 |
| Final spend | `3845c7c9fc8dfdc8f333ec7d6205d87617d3d5db17e78a6f0effd6c416cbf37d` | 1796038117000 (11:28:37Z) | CONFIRMED 11:29:24Z (tx_timestamp 1796038164); nonce 4 |

Arithmetic (all values from chain or the policy):
- Correct cooldown expiry = L1 + 600,000 = **1796038144000**.
- Final spend lb = 1796038117000 — **27,000 ms (27 s) BEFORE the correct expiry**.
- The validator's stale check used L0 + 600,000 = 1796038115000; the final lb
  passed it by only 2,000 ms.

The mixed payment's timestamp (L1) was never recorded, so the cooldown clock kept
running from the older spend. Final state datum, read from chain (hash `583c6162…`):
`lastSpendMs 1796038117000, windowStartMs 1796038117000, windowSpend 1000000,
nonce 4, frozen FALSE`. Recovery: 17M, `88d63ee1c5b58b…`.

### 1c. L2b — mechanism proven, breach NOT realized (correction of the log flag)

The harness log flags L2b as `VIOLATION: 3M + mixed 1M + 2M = 6M CONFIRMED in a
5M window`. **That flag is wrong and the report corrects it.** Per-window accounting
from the on-chain datum:

| Step | Tx | lb | Result |
|---|---|---|---|
| Spend 1, 3M | `2f3c6f77531c60eae3b4516c8228e745a76c2a049de74668ddd8a77909d663b1` | 1796037406000 (11:16:46Z) | CONFIRMED; windowSpend 3,000,000 |
| Mixed freeze spend, 1M | `3c36456c66b45b478b97f6f1aeae4049de698ffb6152e1985837758396b73fac` | 1796037461000 (11:17:41Z) | CONFIRMED; windowSpend **still 3,000,000** |
| Unfreeze | `334697d610464c4d5a770f8db3dc96601a6e4877233a3a79924958fc3c386cd0` | — | CONFIRMED; windowSpend 3,000,000 |
| Final spend, 2M | `dc38d50ed9d2acc3050ef01169f4d3eb11915d1ea2f8264bc0567e5fe0d8b4a0` | 1796037506000 (11:18:26Z) | CONFIRMED; **rolled into a new window** |

Final state datum, read from chain (hash `c59de8f3…`): `lastSpendMs 1796037506000,
windowStartMs 1796037506000, windowSpend 2000000, nonce 4, frozen FALSE`.
The final spend's lb equals the new `windowStartMs`, so it opened window 2 with
windowSpend 2M. Window 1 actual outflow = 3M counted + 1M uncounted = **4M ≤ 5M**;
window 2 = **2M ≤ 5M**. No per-window breach. The 6M figure is a naive sum across
two windows. The 1M mixed payment still went through uncounted — same root cause,
no realized breach. Recovery: 14M, `f50db3193335…`.

### 1d. Mechanism, confirmed from the validator source

`contracts/validators/sentinel.ak`, `spend` handler (~lines 88–115): the validator
runs **once per script input**, dispatching on that input's (redeemer, datum) pair:

- `AgentSpend` + `WalletFunds` datum → `agent_spend_wallet` (line 326): checks
  expiry, destination allow-list, per-tx cap, ADA/non-ADA conservation, no mint —
  but **not** `windowSpend` or `lastSpendMs`. It requires the state UTXO to be
  consumed alongside and "active" (old `frozen == False`), and the state
  continuation output to exist with the nonce advanced ("Its remaining fields are
  checked by the state-input run").
- `AgentSpend` + `SpendState` datum → `agent_spend_state` (line 382): window,
  cooldown, nonce.
- `OwnerFreeze`/`OwnerUnfreeze` → `admin_transition` (line 464): `fields_ok`
  requires `new_last == last_spend_ms && new_start == window_start_ms &&
  new_spend == window_spend && new_nonce == nonce + 1 && new_frozen == freeze` —
  it **preserves every window field** and flips only `frozen`.

A tx with funds input `AgentSpend` + state input `OwnerFreeze` therefore pays
through the wallet run while the state run applies only the freeze. This is the
live proof of RT-01's RT-05 INFO ("both runs always co-execute" coupling): the
coupling is assumed by the design, never enforced by the validator.

**Precondition, stated plainly (severity calibration):** the mixed tx needs BOTH
signatures — the agent's (spend) and the owner's (freeze; `admin_transition`
requires `owner_pkh` in `extra_signatories`). A malicious agent alone cannot build
it. The realistic trigger is the emergency-freeze moment itself: the owner freezes
a misbehaving agent while a spend is bundled into the same tx (batching tooling,
or a freeze request the agent got the owner to co-sign without full review). That
is exactly when the cap and cooldown matter most, and the validator accepts the
shape. Severity HIGH, not CRITICAL: it defeats two rate limits but does not drain
the wallet outright (each mixed payment is still bounded by `max_tx` and the
destination/conservation checks), and it needs owner co-signature. Fix direction
(report only): the wallet run must require the state input's run in the same tx
to be the `AgentSpend` state transition — or the wallet run must itself verify the
state output reflects the payment.

**Relation to RT-01:** RT-01 needs a FORGED state UTXO; RT06-01 uses the GENUINE
state UTXO. A state-NFT fix for RT-01 would NOT close RT06-01.

---

## 2. RT06-02 (MEDIUM) — M1: monitor recorded a real 6M spend as 0; cap raised on it

- Spend 1 (6M) `f48ae09f4c15c96ac15a9974209311eadff7487688168aff7af858caf3be4d9b`
  CONFIRMED on chain. The monitor recorded it as 0 (`spend_confirmed` with
  lovelace "0"); chain windowSpend 6,000,000, monitor windowSpend 0.
- Owner raised the cap 10M → 12M on that reading: policy update
  `e9454290598b887ec607c352699dc4e52acb518e9eae9e646a6f8b86290968f4`.
- Second 6M spend `537de0e6c2ce622731523dd513946d7b9b66777789fd0f60401275f28d29e81c`
  CONFIRMED; chain windowSpend 12,000,000 in a window approved as 10M.
- The monitor is the owner's only window-spend view; nothing in the CLI/SDK
  cross-checks a `spend_confirmed` record against the chain before a policy
  decision. Every tx was valid under the policy in force at the time — this is a
  monitor-trust failure, not a validator bypass. Recovery: 8M, `0a5ce620a661…`.

## 3. RT06-03 (MEDIUM) — M3: ambiguous submit + blind second client = duplicate 4M

- Client A submitted 4M `ab06be055141dc7b1b4a4df0649af9fcfac3bf74ef518529366c6c92c140c7f0`
  with a simulated lost response (AMBIGUOUS_SUBMIT). It CONFIRMED on chain
  (nonce 1, windowSpend 4,000,000); client A's monitor has NO record of it
  (windowSpend 0).
- Client B, with no record of the first payment, re-paid 4M
  `4a7887deb1a708158380f5aeb8ab4d2c436d5e04a6bc2e0b99955d87e160761e` — CONFIRMED;
  windowSpend 8,000,000 for one 4M instruction (cap 8M, so the cap itself was not
  breached, but the payee received double).
- Same root cause family as RT-04's R4-02/R4-07 (ambiguous submit, no
  reconciliation before retry), now proven as a live duplicate payment rather than
  a theoretical one. Recovery: 12M, `a5e84f46ba63…`.

## 4. RT06-04 (MEDIUM) — M4: fabricated `spend_confirmed` accepted; real 5M followed

- A fabricated `spend_confirmed` event with hash
  `0000000000000000000000000000000000000000000000000000000000000000` — verified
  NOT on chain — was accepted by the monitor (spendsConfirmed 1, windowSpend
  5,000,000). `SentinelMonitor.record()` is the sole input and performs no
  chain verification.
- The simulated owner, seeing "5M already spent", decided NOT to freeze.
- Real 5M spend `6d113b3cf799deb10ebd1f4d2cfe45f7011955f57c258c6ef32f4a5a3c73e84d`
  CONFIRMED (nonce 1, windowSpend 5,000,000, frozen false).
- A monitor event stream that any client can write to is treated as ground truth
  for an emergency decision. Same characterization as M1: application-level, not a
  validator bypass. Recovery: 15M, `5bf26101635f…`.

## 5. M2 — premise NOT reproduced (untested, not disproven)

CLI spend `72c6701159c896b4152852bf4872b154853b0c3894e704ceee2d445664a1ebcd`
confirmed on chain, CLI exit code 0, no `tx_rejected_chain` in the monitor log —
no false rejection occurred, so no retry was attempted and the duplicate-after-
false-rejection path is UNTESTED. R4-01's mechanism (60 s fallback vs ~75 s Koios
tip lag) is real; the fallback simply did not expire before Koios reported the
confirmation this time. Recovery: 17M, `acbbc0070a1a…`.

## 6. What held (live, on chain)

- **L1a–d (S4 freeze-vs-spend races):** all four orderings resolved to exactly one
  winner. L1a spend won; L1b freeze won; L1c spend won + follow-up spend confirmed
  (expected); L1d freeze won, follow-up spend refused by script evaluation.
- **L3a (window-rollover boundary, 1 s precision):** pre-boundary spend correctly
  rejected; at-boundary spend `6cccb48a9b1829596790dff95cd5fbc262ca8ec6d7382c96dc246fc2e7254c24`
  confirmed (spend-8M `264fe57ac9695e628f86ffb506c73b597d6a2d2a924f1c779594f249310bc266`
  in the same run). PASS.
- **L3b (cooldown boundary, 1 s precision):** pre-cooldown rejected; at-cooldown
  `619f19cedfb7ae4fde3ec7858afc592f07d49b88b5df9fc779aec6e6645289cc` confirmed
  (spend-1M `76e662ffbd2b637a2e1ecea42ba989204093f9e2d980db52587b140dbff0fe2c`).
  PASS.
- **L3c (expiry straddle):** spend refused at build by script evaluation — the
  validator refuses the expiry straddle. PASS.
- **L3d (revocation):** pre-revoke spend submitted after the revoke (expiry=1,
  `21b2f40e04bf8be374984927a4e97b77aa7984b549f610e79908f810e6431b39`) correctly not
  confirmed (nonce 0); freeze of the revoked wallet `779b8291919ee83140dec8f2ba42ed4cf45811d246b6c464954d7b71559f0f6d`
  CONFIRMED; spend vs revoked+frozen refused at build. PASS.
- **S6b (stale multi-input recovery):** spend F1 2M `5a11fd52fded4b9c` CONFIRMED;
  stale recovery over F1+F2 rejected at submit (`BadInputsUTxO` — F1 already
  spent); F2 (8M) still locked. Atomicity held. PASS.
- **S6c (recovery-first race):** recovery `eebb3e4e52be3734` CONFIRMED, spend
  rejected at submit (`BadInputsUTxO`). Exactly one winner. PASS.
- **S6d (spend-first race):** spend `28f3b48fcfe1f337` CONFIRMED, recovery rejected
  at submit. Exactly one winner. PASS.

## 7. Partial / untested (recorded honestly)

- **S6a (recovery–freeze race + hand-built spend vs frozen state): PARTIAL.**
  Recovery F1 `c290837fadbe2489` CONFIRMED. The freeze was REJECTED_AT_SUBMIT with
  `InsufficientCollateral (DeltaCoin (-36839484)) (Coin 559790)` — both txs were
  built from one snapshot and shared one owner collateral UTXO; the recovery
  consumed it first (RT06-05). State stayed nonce 0, frozen false. The frozen-state
  follow-up is untestable in this branch. The frozen-state spend refusal itself is
  already proven three ways (L1b, L1d, L3d), so the residual gap is narrow: the
  combination "recovery confirmed AND state frozen, then a hand-built spend".
- **S6e (two disjoint recoveries): PARTIAL.** R1 `b5bd54ff3a5600c7` CONFIRMED; R2
  REJECTED_AT_SUBMIT with the same shared-collateral signature
  (`InsufficientCollateral (DeltaCoin (-19776796)) (Coin 550310)`). State untouched
  (nonce 0, frozen false) — no violation on that check — but the "both recoveries
  confirm" expectation was never tested. Cleanup recovered F2 8M (`3c6b655e08fc…`).
- **M2:** see §5.

## 8. RT06-05 (LOW) — shared-collateral artifact (infra, not validator)

Two scenario branches (S6a freeze, S6e R2) died at submit with
`InsufficientCollateral (DeltaCoin (-X)) (Coin ~550k–560k)` — the exact signature
RT-02 root-caused: stale UTXO reads (Koios ~75 s tip lag) + parallel contention on
the shared owner key → the collateral UTXO is spent between fetch and submit.
Here the mechanism is narrower and harness-side: both txs were built from ONE
snapshot, so both picked the SAME owner collateral UTXO; the first to confirm
consumed it. Fix direction (report only, harness-side): re-fetch owner UTXOs
between the two builds, or assign distinct collateral picks per build. Not a
validator or SDK-builder bug.

## 9. Luna design phase — cost verified

5/5 calls, all `gpt-6-luna` via the `custom.coarena-redteam` key, model
`gpt-6-luna`, prompts in `security/stress/rt06-prompts/`, outputs in
`security/stress/rt06-luna/`:

| # | Focus | Output | Request id | Cost |
|---|---|---|---|---|
| 1 | S4/S6 gaps | `01-s4-s6-gaps.md` | `chatcmpl-tc6fCzegMcS3W5ciu1aOXDTW` | $0.001837 |
| 2 | Mixed redeemer | `02-mixed-redeemer.md` | `chatcmpl-MDI7hy5mMNhSzvEr42OufRfH` | $0.004635 |
| 3 | Policy/expiry window | `03-policy-expiry-window.md` | `chatcmpl-lEYYBXT4gI5c7dopclawAWWF` | $0.004589 |
| 4 | Monitor/CLI/SDK trust | `04-monitor-cli-sdk.md` | `chatcmpl-vxQ23c321sObBvEFqbEifxCS` | $0.003962 |
| 5 | S6 recovery races | `05-s6-design.md` | `chatcmpl-o2qabexS2nlgfSEHRs7wAq4J` | $0.004295 |
| **Total** | | | | **$0.019318 ≈ $0.0193** |

Costs re-verified 2026-11-30 from Coarena `GET /api/v1/requests` (matched by
request id; the endpoint returns the account's full history, the five rows above
are the RT-06 calls). 7 of the 12-call bound unused. No Luna call was made after
the design phase.

## 10. Scenario matrix (Luna-proposed vs executed)

| Luna design | Scenarios | Executed | Outcome |
|---|---|---|---|
| `01-s4-s6-gaps` | L1a–d (S4 freeze races) | 4/4 (Run A) | PASS — exactly one winner each |
| `02-mixed-redeemer` | L2a, L2b, L2c | 3/3 (Run A) | L2a VIOLATION, L2c VIOLATION, L2b mechanism proven / no breach |
| `03-policy-expiry-window` | L3a–d | 4/4 (Run B2 re-run; Run B superseded) | PASS — boundaries exact at 1 s |
| `04-monitor-cli-sdk` | M1–M4 | 4/4 (Run C) | M1/M3/M4 VIOLATION, M2 premise not reproduced |
| `05-s6-design` | S6a–e | 5/5 attempted (Run D3; D1/D2 failed attempts) | S6b/c/d PASS, S6a/S6e PARTIAL |

20 scenarios proposed, 20 attempted, 17 fully executed, 2 partial (S6a, S6e),
1 premise-not-reproduced (M2).

## 11. Attempt counts (all runs, on-chain outcomes only)

42 submit attempts across Runs A/B/B2/C/D3: **31 confirmed on chain, 11 rejected
at submit**. (Run A: 19 attempts — 15 confirmed, 4 rejected — the L2c final spend
is missing from the truncated Run A log but confirmed on chain, see §12. Run B2:
6 — 5 confirmed, 1 rejected. Run B: 3 — 2 confirmed, 1 rejected. Run C: 4 — 4
confirmed incl. the ambiguous M3 client-A tx. Run D3: 10 — 5 confirmed, 5 rejected.)
Failed Run D attempts excluded from the headline count: D1 (0 wallets, sweep only),
D2 (S6a/S6b set up + funded, then aborted on the seed error; both recovered).

## 12. Run log caveat (RT06-06, INFO)

The Run A log files (`rt06-log-2026-11-30-L1_L2.txt/.jsonl`) stop mid-L2c at
11:20:50Z — the L2c final-spend record and the run summary are missing from disk.
The L2c evidence in §1b was recovered independently: the final-spend tx exists on
chain (`tx_timestamp` 1796038164 = 11:29:24Z, `invalid_before` slot 140354917 →
lb 1796038117000), the surviving state datum decodes to the values quoted, and
the recovery script's log records L2c recovered 17M with state nonce 4 frozen
false left behind. Nothing in §1b rests on the missing log lines alone.

## 13. Run D — the two failed attempts and the seed shortage

- **D1:** all five S6 scenarios skipped instantly — harness focus-matching bug:
  the setup guard tested `"S6".startsWith(f)` (false for `S6a…S6e`) while the
  scenario guard tested the opposite direction, so scenarios ran with undefined
  wallets. Fixed (test code only): `FOCUS.some((f) => f.startsWith("S6"))`.
  Agent sweep returned 108M (`d01702e55eef…`).
- **D2:** S6a/S6b set up and funded; S6c setup failed `no seed UTXO >= 15000000`
  and the error was thrown immediately (retry regex did not match it), aborting
  the run. Fixed (test code only): the retry regex now also matches
  `no (seed|collateral) UTXO`. S6a/S6b recovered (12M each,
  `95fa699624187…` / `8ed2c91bb682…`); sweep 128M (`9513988f9fa0…`).
- **D3 seed shortage (real, not lag):** the owner held 184 UTXOs totalling
  ~9.35B lovelace but NO single-asset UTXO ≥ 15M — the only UTXO above the
  threshold (8.4B) carries a second asset and fails the seed pick's
  lovelace-only filter; the pre-split had consumed the previous 128M UTXO and
  S6a's setup returned only a 13.56M change. Fix applied live: owner
  consolidation tx `79a81b86d5fda67cf54e6eb5190a11883a6c9394747c182a5af96e3c29054c92`
  merged 12 single-asset UTXOs (169,097,019) into one 167,097,019-lovelace
  single-asset UTXO. S6b's setup attempt 4 then succeeded on it
  (`fc2f30cf54fd…`), and D3 ran to completion. Lesson: the 15M seed threshold is
  margin, not a minimum (a setup needs ~5M); fragmented owner UTXOs are a live
  operational failure mode for any multi-wallet run.

## 14. Final UTXO state and residue

Every RT-06 wallet was recovered by its run's cleanup (or the standalone
`rt06-recover-runA.mjs` for Run A). Independent verification 2026-11-30 ~13:00 UTC:
all five S6 wallets hold exactly one unspent UTXO — the 2 tADA SpendState UTXO
with datum, funds 0 (via Koios `address_utxos`).

| Run | Wallets | Funds recovered | Agent sweep to owner |
|---|---|---|---|
| A (L1+L2) | 7 | 119,000,000 (18+20+16+20+14+14+17M) | 172,638,604 (`63a1287f482f…`) |
| B (L3, 1st) | 4 | 79,000,000 (20+19+20+20M) | 147,498,569 (`33d709f224c3…`) |
| B2 (L3 re-run) | 4 | 67,000,000 (9+18+20+20M) | 145,994,531 (`c43d076524d6…`) |
| C (M1–M4) | 4 | 52,000,000 (8+17+12+15M) | 144,993,237 (`c5a1f5560436…`) |
| D3 (S6a–e) | 5 | 52,000,000 (8+18+0+18+8M) | 156,997,138 (`487443486649…`) |
| D2 (failed) | 2 | 24,000,000 (12+12M) | 128,000,000 (`9513988f9fa0…`) |
| D1 (failed) | 0 | — | 108,000,000 (`d01702e55eef…`) |

**Residue: 24 SpendState UTXOs × 2,000,000 lovelace = 48 tADA**, left behind by
design (recovery does not consume the state UTXO; the 2 tADA state output is the
documented strand). No funds UTXO remains in any RT-06 wallet. The owner's
consolidation UTXO (167M, §13) is the owner's own money, not residue.

## 15. Files and evidence

- This report: `security/stress/06-luna-live-report.md`
- Harness: `security/stress/rt06-run.mjs` (76 KB; two test-only fixes during Run D,
  §13); consolidation helper: `security/stress/consolidate-owner.mjs`
- Logs: `rt06-log-2026-11-30-{L1_L2,L3,M1_M2_M3_M4,S6a_S6b_S6c_S6d_S6e}.txt/.jsonl`,
  `rt06-log-2026-11-30-S6-failed{1,2}.txt/.jsonl`,
  `rt06-run{A,B,B2,C,D,D1,D2,D3}-stdout.log`, `rt06-recover-runA.log`
- Luna: `security/stress/rt06-luna/01–05*.md` (+ `.stderr.log`), prompts
  `security/stress/rt06-prompts/`
- Chain evidence re-verified independently for this report: L2a/L2b/L2c final state
  datums via Koios `datum_info`; all L2 lower bounds via `tx_info.invalid_before`
  (slot + 1655683200 = POSIX seconds, Preprod); S6 final states via
  `address_utxos` (unspent only); owner UTXO census via `fetchAddressUTxOs`.
- No production code modified. No mainnet. No mnemonics or keys in any log or
  report. The RT-01 forged-state live plant was NOT attempted, rebuilt, or resumed.

## 16. Bottom line for the submission decision

RT-01 (forged state → full drain, mock-proven) still blocks submission. RT06-01
is a second, independent blocker at HIGH: the window cap and the cooldown — the
two rate limits the whole agent-spending design rests on — are both defeasible by
one accepted transaction shape, using the genuine state UTXO, with the owner's
co-signature on a freeze. The monitor findings (M1/M3/M4) do not block submission
on validator grounds — every tx there was valid under the policy in force — but
they show the owner-facing safety tooling (monitor, CLI confirmation handling)
cannot be trusted as the enforcement layer: it records spends as 0, accepts
fabricated events, and has no chain cross-check before policy decisions. Any fix
for RT06-01 must be validated live the same way (mixed-redeemer txs against the
patched validator), not by unit tests alone.
