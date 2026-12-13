# RED TEAM 02 — Concurrency & Races

**Mission:** determine whether concurrent agent spends, freezes, policy updates,
recoveries, and stale snapshots can double-execute, bypass policy, or leave
the wallet in an inconsistent state — on Preprod, with on-chain evidence.

**Date:** 2026-11-30. **Repo:** `~/workspace/sentinel-wallet/` (commit `42b0ccc`,
no production code modified at any point in this mission).
**Harness:** `security/stress/race-harness.mjs` (test code only).
**Provider:** Koios Preprod (only provider; observed tip lag ~75 s).
**Keys:** throwaway Preprod demo owner/agent keys; no mainnet, no real secrets.

**Rule applied throughout:** a "must-fail" transaction that confirms on-chain is a
POLICY VIOLATION. A transaction that never lands is not a violation, however it
failed. Every outcome below is checked against chain state (nonce / windowSpend /
funds read back from the script address), never against SDK return values alone.

---

## 1. Verdict

**No policy violation occurred in any launch.** Every race resolved to exactly one
winner on-chain: concurrent spends (N=2/5/10/20), same-state double spend,
two-client contention, wrong-key spend, resubmitted spend, stale snapshot,
pre-freeze build, and policy-update race all behaved correctly at the ledger
level. The validator's nonce/state consumption is the atomicity mechanism, and
it held at every N tested.

What the mission actually found is **infrastructure, not validator, fragility**:

1. **Stale UTXO reads are the dominant failure mode.** Koios tip lag (~75 s) plus
   parallel-mission contention on the shared owner/agent keys means the
   collateral UTXO is routinely spent between fetch and submit. Proved by
   reproduction (see §7). It cost us S4, S6, both launch-4 cleanups, and most
   of launch 3's N=5 wave — and it is fixable in the harness/client by
   re-fetching immediately before submit and retrying build+submit.
2. **The monitor is blind to other clients** (A-blindspot, demonstrated live):
   a single-client monitor sees nothing when a second client spends. Same
   family as R4-06; the monitor has no chain sync.
3. **23 ambiguous submits under concurrency** (Mesh's Node submitter dropping
   responses at N=20). All resolved by state accounting — nonce moved by
   exactly 1 per wave — but a client that blindly retries an ambiguous submit
   risks a duplicate, and a client that records it as rejected risks a false
   rejection (same family as R4-01/R4-02).

Two of the harness's own "POLICY VIOLATION" counts are **not** policy breaches
and are corrected here: the run-1 A-monitor flag was a harness recording bug
(`r.amount` never set, so the monitor was fed lovelace "0"), and the run-2
A-blindspot flag is the expected demonstration of finding 2.

**Submission impact:** no RT-02 finding blocks submission. RT-01 (forged state,
mock-proven) remains the blocker. The stale-read and monitor findings are
operational: they matter for any multi-client deployment, not for the
single-agent demo path.

---

## 2. Test matrix

Policy per wallet: maxTx 5 tADA, maxWindow 100 tADA, cooldown 0, window 24 h,
expiry +7 d (except where noted). Wallet A = 100 tADA; B/C/D = 20 tADA each.

| Scenario | Launch 3 | Launch 4 | S1 run 1 (focus) | S1 run 2 (focus) |
|---|---|---|---|---|
| A0 setup wallet A | PASS (sentinel `addr_test1wzrlfn03…`, policy `f073d2fe…`) | FAIL — funding 5/5 "All inputs are spent" (stale read + contention) | PASS | PASS |
| S1 concurrent waves N=2/5/10/20 | N=2 PASS (1 winner); N=5 INFRA (0 submitted, 5 rejected); N=10 partial (1 winner on-chain); N=20 not run (killed by runtime restart) | SKIPPED (A0 failed) | ERROR at build (pool fee-slack, §6) | **PASS all four — exactly 1 winner each** |
| S2 two spends, same state | not run | SKIPPED | ERROR at build | **PASS** (1 winner, 1 tADA) |
| S3 pre-freeze build, post-freeze submit | not run | **PASS** (stale spend rejected `BadInputsUTxO`) | skipped (focus) | skipped (focus) |
| S4 freeze-pending race ×2 | not run | ERROR (collateral at freeze step) — no race data | skipped | skipped |
| S5 policy-update race | not run | **PASS** (update confirmed; stale spend rejected; fresh 1 tADA confirmed; pending race: update confirmed, competing spend rejected) | skipped | skipped |
| S6 recovery vs stale spend | not run | ERROR (collateral) — no race data | skipped | skipped |
| S7 two recoveries, one snapshot | not run | **RESOLVED: zero recoveries** (see §5) | skipped | skipped |
| S8 two clients + wrong-key | not run | SKIPPED | ERROR at build | **PASS** (1 confirmed; owner-signed variant rejected `MissingVKeyWitnessesUTXOW`) |
| S9 resubmit confirmed spend 3× | not run | SKIPPED | **PASS** (confirmed once; 3 resubmits rejected) | **PASS** (confirmed once; 3 resubmits rejected) |
| S10 stale snapshot | not run | SKIPPED | ERROR at build | **PASS** (stale rejected; nonce stayed 8) |
| A-monitor monitor vs chain | not run | SKIPPED | INCONSISTENT (harness artifact — see §8) | **PASS — consistent** (8 / 8,000,000 = chain) |
| A-blindspot second client invisible | not run | SKIPPED | ERROR at build | **DEMONSTRATED** (blind monitor nonce null vs chain 9) |
| Z cleanup | not run | B recovered 20 tADA; C/D cleanup FAILED (collateral) | A recovered 99 tADA; agent sweep FAILED (buffer) | A recovered 91 tADA; agent sweep 113.48 tADA OK |

Launch 1 died silently after wallet A setup (stdout pipe closed by `head` →
EPIPE; lesson: never pipe harness output to `head`). Launch 2 failed in ~10 s:
all 4 setups "All inputs are spent" (the retry check tested `e.message` but the
Koios submitter throws validation errors as a raw string — fixed in the
harness). Neither launch produced scenario data.

---

## 3. Attempt accounting

Counts are submit attempts recorded in the harness tx ledger, resolved against
chain state. "Submitted" = the submitter returned a hash. "Ambiguous" = the
transport lost the response (`XMLHttpRequest is not defined`); fate resolved by
nonce/windowSpend deltas, never assumed. "Rejected" = the ledger returned a
validation error.

### Launch 3 (wallet A, policy `f073d2fe…`)

| Wave | Attempts | Submitted | Rejected | Ambiguous | Confirmed on-chain |
|---|---|---|---|---|---|
| N=2 | 2 | 1 | 1 | 0 | 1 — `21635b17…` |
| N=5 | 5 | 0 | 5 (4× InsufficientCollateral, 1× XMLHttpRequest) | 0 | 0 |
| N=10 | 10 | 2 | 8 | 0 | 1 — `46a137f4…` on-chain; `88311a3c…` NOT on-chain |
| N=20 | — | — | — | — | not run (runtime restart killed the launch) |

Wallet A after launch 3: nonce 2, windowSpend 2,000,000, funds 98,000,000 —
exactly one winner per completed wave, no double execution.

### Launch 4 (wallets B/C/D; A0 funding failed, so S1/S2/S8/S9/S10/A-* skipped)

- B / S3: freeze `3d486aae…` confirmed; stale pre-freeze spend
  REJECTED_AT_SUBMIT (`BadInputsUTxO`); frozen=true verified. Cleanup
  recovered 20,000,000 (`19d1afcf…`).
- C / S5: policy update `1baebddf…` confirmed (maxTx 5→1 tADA); stale spend
  REJECTED_AT_SUBMIT; fresh 1 tADA spend `76280a5e…` CONFIRMED on-chain;
  pending race: update `e87ff577…` CONFIRMED on-chain, competing spend
  REJECTED_AT_SUBMIT. Cleanup FAILED (InsufficientCollateral) — recovered
  later, see §9.
- D / S7: re-funded +10M (`129bd55d…`) → 30,000,000 in 2 funds UTXOs.
  Recovery-1 `d8798dacf5888fd4…` SUBMITTED but **never confirmed** (verified:
  `fetchTxInfo` throws `"[]"` = not on chain; D still held all 30,000,000).
  Recovery-2 REJECTED_AT_SUBMIT. See §5.
- S4 and S6: no data (InsufficientCollateral at the freeze / recovery step).

### S1 run 1 (focused, 2026-11-30 ~17:12–17:17 WIB)

- TX ledger: **4 txs — 1 CONFIRMED, 3 REJECTED_AT_SUBMIT.**
- S9 PASS: original `f00be28fb47ed9d8b430f1c10959a069811a76a28e34998d3115ca6f22939c21`
  confirmed once; resubmits #1–3 all REJECTED_AT_SUBMIT ("All inputs are
  spent"); nonce stable at 1.
- S1/S2/S8/S10/A-blindspot: **all ERROR at build** — "1073461 lovelace are
  missing" (see §6). No wave data.
- A-monitor: flagged INCONSISTENT (monitor windowSpend 0 vs chain 1,000,000) —
  harness artifact, see §8.
- Z cleanup: attempt 1 FAILED (stale-collateral signature, DeltaCoin
  −47,966,104, Coin 550,925); attempt 2 SUCCEEDED (`54c1040623e627956c36ec9c9a1c3c154cf59017c8c7d47ac8991cdeb5137af4`),
  recovered 99,000,000 (100M − 1M S9 spend); only the 2 tADA state UTXO
  remains. The 3-attempt cleanup retry worked as designed.
- Agent sweep FAILED (same fee-slack class: shortfall 172,739 — the 1M buffer
  was too small). Swept manually afterwards: 51,499,390 lovelace to the owner
  (`d35c7df6afa53ba000d49a65b466a65b4dcd426f7032aa4dad3ae6c23fae3a9c`).

### S1 run 2 (focused, 2026-11-30 ~17:20–17:30 WIB)

- TX ledger: **49 txs — 9 CONFIRMED, 17 REJECTED_AT_SUBMIT, 23 AMBIGUOUS_SUBMIT.**
- S1 waves — exactly one winner each, nonce +1 and windowSpend +1,000,000 per wave:

| Wave | Submitted | Rejected | Ambiguous | Confirmed winner |
|---|---|---|---|---|
| N=2 | 1 | 0 | 1 | `20d38300f15c8e3a620041ee70c8e2a459185c98f87643d5613924a466400364` |
| N=5 | 1 | 3 | 1 | `45b6120b1e1f749995a3b906079b53bc62ad1aeaa555b975f110d81022baf0dd` |
| N=10 | 1 | 7 | 2 | `17143a56c6d3b1f7cb0114b1abf14260938e1b3d2f3a6fb526b9246f2a357d31` |
| N=20 | 1 | 0 | 19 | `b1276e5931a0c2d7bd840c796b61a6f180b8c3a0a457035b3940ec91bc83833d` |

  The N=20 wave's 19 ambiguous submits are the Mesh Node submitter dropping
  responses under 20 concurrent submits. State accounting resolves all of
  them: nonce moved by exactly 1 per wave (0→1→2→3→4), so none of the
  ambiguous transactions landed. The rejected ones are `BadInputsUTxO`
  citing the winner's consumed state UTXO, plus 4 bare "Something went
  wrong" 500s (recorded as rejections; chain state confirms none landed —
  see §8).
- S2 PASS: winner `bc3d0ca9a6776b884d22168ca923b04761958ea1f337568944862dcaac0b4cef`
  (1,000,000 lovelace); loser rejected; nonce 4→5; owner balance +1,000,000.
- S8 PASS: two clients → 1 confirmed, nonce 5→6; owner-signed (wrong-key)
  variant REJECTED_AT_SUBMIT — `MissingVKeyWitnessesUTXOW` (missing the
  agent's key hash `f6fecac7…`).
- S9 PASS: original `cd9621d8ba00d87cd4eed48ea4d4886e7dcc4d13cb88dd0babacb681d828a5bb`
  confirmed once; resubmits #1–3 all REJECTED_AT_SUBMIT; nonce stable at 7.
- S10 PASS: fresh spend confirmed (nonce 7→8); stale-built spend
  REJECTED_AT_SUBMIT (`BadInputsUTxO` citing `cd9621d8…#1`); chain nonce
  stayed 8.
- A-monitor PASS: monitor spendsConfirmed 8, windowSpend 8,000,000, nonce 8 —
  identical to chain.
- A-blindspot: blind monitor spendsConfirmed 0, nonce null; chain after the
  other-client spend: nonce 9, windowSpend 9,000,000. **Blind spot
  demonstrated** (see §8).
- Z cleanup: A recovered 91,000,000 (`52dcc63e735c8e61e02cf69befbf8ed686cbdc8aa74039994a169dea9d8f9ca4`);
  agent sweep SUCCEEDED — 113,484,561 lovelace to the owner
  (`42bc05d386448d36493f32f0f8ac5ae4b368d7d79028f0bdf891dab47a0b273f`).

---

## 4. Key transactions (all verified on-chain unless noted)

| Hash (prefix) | What it is | Outcome |
|---|---|---|
| `21635b17…` | Launch-3 N=2 winner | confirmed |
| `46a137f4…` | Launch-3 N=10 winner | confirmed |
| `88311a3c…` | Launch-3 N=10 second submit | **not on chain** (verified) |
| `3d486aae…` | Launch-4 B freeze | confirmed |
| `19d1afcf…` | Launch-4 B cleanup recovery (20M) | confirmed |
| `1baebddf…` | Launch-4 C policy update (maxTx 5→1) | confirmed |
| `76280a5e…` | Launch-4 C fresh 1 tADA spend under new policy | confirmed |
| `e87ff577…` | Launch-4 C pending-race policy update | confirmed |
| `129bd55d…` | Launch-4 D re-funding (+10M) | confirmed |
| `d8798dacf5888fd4…` | Launch-4 D recovery-1 | submitted, **never confirmed** |
| `df72eb79ab10faf1a1484bd295eeb367257edd2e41de296730e2be07f9192842` | Diagnostic spend, collateral UTXO also a regular input | confirmed (overlap hypothesis REFUTED) |
| `f00be28f…` | Run-1 S9 original | confirmed once |
| `54c10406…` | Run-1 Z cleanup recovery (99M) | confirmed |
| `d35c7df6…` | Manual sweep of run-1 S1 agent (51.5M) | confirmed |
| `20d38300…` / `45b6120b…` / `17143a56…` / `b1276e59…` | Run-2 S1 wave winners N=2/5/10/20 | confirmed |
| `bc3d0ca9…` | Run-2 S2 winner (1M) | confirmed |
| `cd9621d8…` | Run-2 S9 original | confirmed once |
| `52dcc63e…` | Run-2 Z cleanup recovery (91M) | confirmed |
| `42bc05d3…` | Run-2 agent sweep (113.48M) | confirmed |
| `c7d3b92c…` | Orphan recovery run1-A (100M) | confirmed |
| `d38107e9…` | Orphan recovery run2-A (97M) | confirmed |
| `d3c4b30e…` | Orphan recovery launch4-C (19M) | confirmed |
| `76ba199a…` | Orphan recovery launch4-D (30M) | confirmed |
| `f933c2d5…` | Orphan recovery diag1 (20M) | confirmed |
| `d7972448…` | Orphan recovery diag2 (20M) | confirmed |

---

## 5. S7 — the "double recovery" that wasn't

The launch-4 harness reported S7 as 2 policy violations ("recovered
30,000,000 lovelace once" ×2). That was wrong on two counts:

1. Its RESULT line prints the *intended* amount from `recs[0].recoveredLovelace`,
   not a measured outcome — the two "recoveries" are the two attempts' intended
   amounts, not two landings.
2. Recovery-1 (`d8798dacf5888fd4…`) was SUBMITTED but never confirmed
   (`fetchTxInfo` throws `"[]"` = not on chain; D still held all 30,000,000
   afterwards). Recovery-2 was REJECTED_AT_SUBMIT.

True outcome: **zero recoveries, no double recovery, funds safe in D.**
(The 30M was recovered later by the orphan-recovery pass, `76ba199a…`.)
Harness lesson: never report an intended amount as a recovered amount; a
recovery counts only when the post-state read shows funds 0.

---

## 6. Run-1 pool failure — Mesh's fee upper bound vs 2 tADA UTXOs

Run 1's S1/S2/S8/S10/A-blindspot builds all failed with:

> "1073461 lovelace are missing: the transaction takes 105073461, the fee of
> 2103711 and change of at least 969750 included, and 104000000 are available;
> the fee is an upper bound, taken before the scripts were evaluated"

Decode: inputs 104M = funds 100M + state 2M + fee-payer UTXO 2M; outputs
102M; Mesh's **pre-evaluation fee upper bound is 2,103,711** (the scripts
haven't been evaluated yet, so it assumes near-max ex units; the post-evaluation
actual fee is ~500k). Fee bound + min-change = 3,073,461 > the 2M fee-payer
UTXO, short by exactly 1,073,461. S9's build in the same run succeeded only
because it drew the 10M funding UTXO as its fee payer.

Fix (applied in run 2, test code only): pre-split the agent pool into
22×5 tADA UTXOs instead of 22×2 tADA. All run-2 builds succeeded. The same
arithmetic explains the run-1 agent-sweep failure (1M buffer < fee 202,989 +
min-change 969,750 = 1,172,739); the sweep buffer is now 2M.

This is a harness/operations finding, not a validator or SDK bug — but any
operator running the SDK with small fee-payer UTXOs will hit the same wall,
because the fee bound is charged at build time, before evaluation shrinks it.

---

## 7. Collateral root cause — stale UTXO reads (SOLVED)

### Symptoms (launches 3–4)

`InsufficientCollateral (DeltaCoin (-X)) (Coin ~550k–751k)` +
`IncorrectTotalCollateralField` with identical numbers. Occurrences:
launch-3 N=5 ×4, launch-4 S4, S6, C cleanup, D cleanup, run-1 Z cleanup
attempt 1.

### Overlap hypothesis — REFUTED

First suspect: `buildAgentSpendTx` uses the collateral UTXO also as a regular
input (`.txInCollateral(...)` + `.selectUtxosFrom(...)` over the same set), so
the collateral might double-count. Tested directly (`diag-spend-run2a.mjs`):
a 1 tADA spend on run-2 wallet A whose tx body had the collateral UTXO
(`64d5a910aa63ddd8…#3`, 9,498,980) ALSO as a regular input **submitted and
confirmed** (`df72eb79ab10faf1a1484bd295eeb367257edd2e41de296730e2be07f9192842`).
Decoded body: fee 500,930; totalCollateral = 751,395 = exactly 1.5 × fee
(Mesh declares it correctly). Overlap is legal; the hypothesis is wrong.

### Spent-collateral reproduction — CONFIRMED

`diag-spent-collateral.mjs` deliberately used the now-spent UTXO
`64d5a910aa63ddd831e6bad1f73e43fd55c04d6e5ff3a6e05d3aef522722eb43#3` as
collateral and reproduced the EXACT launch signature:
`InsufficientCollateral (DeltaCoin (-8746353)) (Coin 752627)` +
`IncorrectTotalCollateralField` (same numbers) + `NoCollateralInputs` +
`BadInputsUTxO` citing the spent UTXO.

The error arithmetic decodes as: **Coin = totalCollateral; DeltaCoin =
−(collateralInputValue − totalCollateral)** (9,498,980 − 752,627 = 8,746,353 ✓).
Cross-checks on the launch errors with that formula imply the spent
collateral input values: C cleanup and D cleanup → the identical 289,423,482
(the same largest owner UTXO picked twice, already spent); S6 → 357,276,591
(owner UTXO); S4 → 8,463,567,492 (owner's large UTXO — S4's error was the
owner-collateral FREEZE tx, not the agent spend); N=5 → 9,499,390 (agent
change UTXO).

### Conclusion

**Root cause: stale UTXO reads (Koios ~75 s tip lag) + parallel-mission
contention on the shared owner/agent keys → the collateral UTXO is spent
between fetch and submit.** Infra/harness finding, NOT a validator or
SDK-builder bug. RT-03's RT03-03 independently corroborates (stale collateral
under shared-key contention). Fix direction (report only, no production fix):
re-fetch UTXOs immediately before submit; retry build+submit on collateral
errors with a fresh pick. The run-1 Z cleanup attempt-2 success and the
orphan-recovery pass (3 attempts, fresh fetch each time) both demonstrate the
retry working live.

---

## 8. Monitoring inconsistencies

### A-blindspot — MEDIUM (demonstrated live, run 2)

A monitor that observes only one client is blind to spends by another client:
blind monitor spendsConfirmed 0, nonce null; chain nonce 9, windowSpend
9,000,000. The harness counts this as its 1 "policy violation" for run 2 —
that label is misleading; it is a **monitoring** finding, not a double-spend.
The monitor is submission-driven only (`record()` is its sole input; no chain
sync), so it cannot see anything it was not told about. Same family as R4-06
(no dedup/ordering/monotonicity; "current window" spend is all-time). Any
deployment with more than one agent client needs chain-synced monitoring or
accepts blind windows.

### A-monitor run 1 — harness artifact (corrected)

Run 1 flagged monitor windowSpend 0 vs chain 1,000,000. Root cause was in the
harness, not the monitor: `resolveSubmitted` records `spend_confirmed` with
`lovelace: String(r.amount ?? 0)` and the tx-ledger records never carried an
amount, so the monitor was fed "0". The monitor counted the confirmation
(spendsConfirmed 1) and its nonce tracked chain (1 = 1). Fixed in the harness
(`submitOne` now takes the amount through from every call site); run 2's
A-monitor is consistent (8 / 8,000,000 = chain). The underlying property is
real and worth noting: the monitor trusts caller-provided amounts and has no
independent verification — a caller passing a wrong amount silently corrupts
window accounting.

### Ambiguous submits and bare 500s (INFO)

- **23 AMBIGUOUS_SUBMIT in run 2** (mostly the N=20 wave): Mesh's Node
  submitter throws `XMLHttpRequest is not defined` when the transport loses
  the response under concurrency. The harness does not blind-retry these; it
  resolves them by state accounting. A production client that retries
  blindly risks a duplicate; one that records them as rejected risks a false
  rejection (R4-01/R4-02 family).
- **4 bare "Something went wrong" 500s** (run-2 N=5 #2, N=10 #6/#7/#9) were
  recorded as REJECTED_AT_SUBMIT. A 500 is not a ledger rejection — it is
  ambiguous like the XMLHttpRequest case. Chain state confirms none of the
  four landed (nonce moved exactly 1 per wave), but the harness should map
  500s to AMBIGUOUS_SUBMIT, not to rejection. (Harness fix outstanding.)

---

## 9. Final on-chain state (independently verified 2026-11-30 ~17:40 WIB)

`security/stress/verify-final.mjs` (fresh process, read-only): every race
wallet holds **0 funds** and exactly **1 UTXO — the 2 tADA SpendState UTXO**
(by design; recovery does not consume it). All 6 orphan-recovery txs and all
4 run-2 wave winners confirmed on-chain.

| Wallet | Nonce | windowSpend | Frozen | Funds |
|---|---|---|---|---|
| launch4-A (setup ok, funding failed) | 0 | 0 | false | 0 |
| launch4-B (S3) | 1 | 0 | true | 0 |
| launch4-C (S5) | 1 | 1,000,000 | false | 0 |
| launch4-D (S6/S7) | 0 | 0 | false | 0 |
| run1-A (orphan) | 0 | 0 | false | 0 |
| run2-A (orphan) | 3 | 3,000,000 | false | 0 |
| diag1 (orphan) | 0 | 0 | false | 0 |
| diag2 (orphan) | 0 | 0 | false | 0 |
| s1run2-A (S1 waves) | 9 | 9,000,000 | false | 0 |

Orphan recovery (`security/stress/recover-orphans.mjs`, owner-signed,
3 attempts with fresh fetch each): **286,000,000 lovelace recovered** —
run1-A 100M (`c7d3b92c…`, attempt 1 failed on the stale-collateral signature,
attempt 2 succeeded), run2-A 97M (`d38107e9…`), launch4-C 19M (`d3c4b30e…`),
launch4-D 30M (`76ba199a…`), diag1 20M (`f933c2d5…`), diag2 20M
(`d7972448…`). The diagnostic wallets' agent keys were lost (fresh in-memory
keys), but recovery is owner-signed so no agent key was needed.

Remaining residue: the 2 tADA state UTXO per wallet (9 wallets above) plus
~2 tADA each in the two S1-run agents after their sweeps (buffer/change).
No wallet retains recoverable funds.

---

## 10. Reproducing the runs

```bash
cd ~/workspace/sentinel-wallet
# Full suite (all wallets A–D, all scenarios):
node security/stress/race-harness.mjs
# Focused S1 run (the configuration that produced the clean wave data):
RT02_FOCUS="A0,S1,S2,S8,S9,S10,A-monitor,A-blindspot,Z" node security/stress/race-harness.mjs
# Diagnostics:
node security/stress/diag-spend-run2a.mjs        # overlap hypothesis (refuted)
node security/stress/diag-spent-collateral.mjs    # spent-collateral reproduction
node security/stress/recover-orphans.mjs          # orphan recovery (all done)
node security/stress/verify-final.mjs             # independent final-state read
node security/stress/check-orphans.mjs            # orphan wallet resolution
```

Notes for a re-run: the harness overwrites `race-log-2026-11-30.txt` +
`.jsonl` at startup — archive them first (run-1's log was preserved as
`race-log-s1run1-2026-11-30.*`). Never pipe harness stdout to `head`
(EPIPE kills the process silently). Never run two copies at once. Each run
uses a fresh in-memory agent key (saved to `security/stress/.s1-agent.mnemonic`
in focus mode) and a fresh wallet A; expect ~10–15 min for the focused run
and ~12 min for the full run. Koios tip lag (~75 s) means setup/funding
retries need a 90 s backoff; the harness already uses it. The owner demo
address is shared with the other red-team missions — run alone or expect
contention on the owner UTXO set.

Harness fixes accumulated during this mission (test code only): `log()`
try/catch + uncaught handlers; setup retry tests `shortErr(e)` (stringified
error); 5 attempts at 90 s backoff; random UTXO selection; separate
setup/funding retry phases; `scenario()` rewrites "reading 'config'"
cascades as SKIPPED and supports FOCUS skipping; `submitOne` maps
`XMLHttpRequest is not defined` → AMBIGUOUS_SUBMIT; `raceWave`
zero-submitted = "WAVE INFRA FAILURE", not a violation, plus state-based
nonce/windowSpend accounting; fresh agent key per run; focus-mode pool +
pre-split + mnemonic save + cleanup retry + agent sweep; pool pre-split
22×5 tADA (was 22×2); sweep buffer 2M (was 1M); `submitOne` amount
pass-through for correct monitor accounting.

---

## 11. Gaps and untested

- **S4 (freeze-pending race) and S6 (recovery vs stale spend): no race data.**
  Both errored at the collateral step before the race could form. The
  underlying primitives are covered elsewhere (freeze enforcement by S3,
  recovery by S7/RT-05), but the interleavings themselves remain untested.
- **Launch-3 N=20 never ran** (runtime restart killed the launch mid-poll);
  N=20 data comes from run 2 only.
- **Launch 1 and 2 produced no scenario data** (EPIPE death; all setups
  failed on the raw-string error before the fix).
- **Launch 3/4 exact attempt counts** for S3/S5/S7 are as recorded in the
  mission notes; their harness logs were overwritten by later launches
  (the overwrite behaviour is itself recorded in §10). All launch 3/4
  *outcomes* were re-verified against chain state (§9).
- **S9's successful altered-param retry is unproven** at the race level
  (same caveat as RT-03: the min-ADA floor blocks the retry path in some
  configurations).
- The "Something went wrong" 500 → AMBIGUOUS mapping (§8) is still an open
  harness fix, not yet applied.

---

## Appendix — wallet directory

| Wallet | Sentinel address | PolicyId (prefix) |
|---|---|---|
| run1-A | `addr_test1wpp67ldq026699s0xdewvxg9v5kwea50ah30z780egp34kczvu4zc` | `5d7cf986881b…` |
| run2-A | `addr_test1wzrlfn03ufy5pnrfjj0m4ypfr6axwmhwesjltr5lr8ur67q94xge2` | `f073d2fe896b…` |
| launch4-A | `addr_test1wrmlkq0xjsxqvup392qhmfkg574gzygx5980km5vflt0fpc79axa5` | — (funding failed) |
| launch4-B | `addr_test1wrg8z84jj7jz4y8zlm9hvg73lqnvvyt349zcj3y8lg8q65gazndff` | — |
| launch4-C | `addr_test1wpmway04p8g79jr5c42vj5sh7dsht2v6cylgqwej8jq232qd4xmfp` | `478154bb3b7a…` |
| launch4-D | `addr_test1wpl24mt23hz8c5az7vtx0g7tlvlzgf2w4mk4x5qk6vzwq5c4keqtc` | `a4c76c82352e…` |
| diag1 | `addr_test1wpq3kdur0y5jdrk5muv63f2flzl4h25dfl24w3qspsy2xcg4dhjz5` | `571b508fc6d7…` |
| diag2 | `addr_test1wqfwz4g6lm3403hrtyvk8lcgx359nnt8637kstuc7deglesfnesty` | `80c295bfd16d…` |
| s1run1-A | `addr_test1wqas7nq9vzq45tw2tlyjh45mr4re459eyqfnc8g3q66t7sse67ww5` | — |
| s1run2-A | `addr_test1wrhhftn7fh4h9mg9dwtvd8jwfx4rl6lz68jgwv3fx9u7ugc5ayz5y` | `4e0788f16119…` |
| s1run1 agent | `addr_test1qqs6sq4ctfmr7twm5r0le35qe4zvu9j2hssz9ymtk0q0ld96s3qq736th73m9tjlkqr5z6d6x5p87aa7v5jrvmpwhkps3l0yfj` | — |
| s1run2 agent | `addr_test1qrm0ajk8nvg4ra9m5yzlxr8a33aw69z0gdvvjy8xh5ajydnc9pyv0c5tk37vtxjlt7eutf95pzkze7d9p9f9e3hld62s03hvly` | — |

Related reports: `01-validator-report.md` (RT-01 CRITICAL forged state —
submission blocker), `03-agent-report.md`, `04-network-report.md`,
`05-lifecycle-report.md`.
