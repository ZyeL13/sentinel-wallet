# RED TEAM 05 — Wallet Lifecycle and Recovery Stress Test

| | |
|---|---|
| **Mission** | Determine whether Sentinel Wallet can enter an unrecoverable, inconsistent, or unauthorized state during its complete lifecycle |
| **Date** | 2026-11-30 |
| **Network** | Cardano Preprod (testnet only; no mainnet, no real secrets) |
| **Repo** | `~/workspace/sentinel-wallet/` (commit `42b0ccc`; `git status` shows only `security/` untracked — no production code touched) |
| **Validator** | `contracts/validators/sentinel.ak`, spend hash `a501cc8e2560bbd3b4decf2aca8f6487124e816591228548d4f95571` |
| **Harness** | `security/stress/rt05-lifecycle.mjs` (+ `rt05-verify.mjs`, `rt05-submit-child.mjs`) |
| **Raw log** | `security/stress/rt05-log-2026-11-30.jsonl` (every RESULT carries scenario/wallet/verdict/detail) |
| **Scope rule** | No production fixes. No RT-01 forged-state plant (separate, stopped line of work). On-chain outcomes only — SDK return values were never trusted alone. |

## Verdict at a glance

**All 15 scenarios tested. All 15 pass on clean re-runs.** No HIGH or CRITICAL defect was found in the lifecycle/recovery surface.

- 48 PASS records in the log (46 scenario records + 2 cleanup records). The 5 FAIL and 11 ERROR records are all accounted for below — every one is a harness artifact, a contention casualty, or a corrected mis-read; each scenario was re-run clean afterwards (see § Methodology notes).
- 2 LOW findings (pre-signed-recovery fragility; identical-bytes resubmit fragility), 5 INFO findings (two confirmed irrecoverable-by-design states, recovery ignoring expiry/state, stale-read methodology, lost-response ambiguity).
- The known RT-01 CRITICAL (forged SpendState, from RED TEAM 01) is **not** re-tested here and still blocks submission. Nothing in this mission contradicts it.

## Method

- **15 disposable wallets** (W1–W15, each a fresh setup = new one-shot Policy NFT + new script address; default policy: maxTx 5 tADA, maxWindow 50 tADA, cooldown 0, window 24h, expiry +7d, destinations `[owner]`). Agent funded once, shared.
- **Scenario → wallet mapping:** W1 = S1–S4, S11 (artifact), S15; W8 = S11 clean re-run; W2 = S5/S6 first attempt; W9 = S5/S6 clean re-run; W3 = S7/S8 first attempt; W10 = S7/S8 clean re-run; W4 = S9; W5 = S10 first attempt; W11 = S10 clean re-run; W6 = S12 first attempt; W12 = S12 clean re-run; W7 = S13/S14 first attempt; W13/W14 = S13/S14 clean re-runs; W15 = cleanup of orphan wallets.
- **Verification:** every claimed outcome was checked on-chain — `fetchTxInfo` confirmation polling, Preprod Koios REST `tx_info` / `tx_utxos` / `address_utxos` / `datum_info` spot checks, and a fully independent read-back (`rt05-verify.mjs`, raw Koios fetch + datum resolution by hash, different code path and time from the harness).
- **Contention environment:** RED TEAM 02/03/04 ran concurrently on the same throwaway demo keys and the same Koios Preprod endpoint. The harness evolved retries during the mission (smallest-sufficient-first UTXO pick, spent-ref exclusion from `BadInputsUTxO` errors, 5 attempts, 45–60 s sleeps to out-wait Koios' ~75 s tip lag). Failures that never reached script evaluation are labelled contention artifacts, not wallet verdicts.
- **Non-ADA asset:** no Preprod test token was at hand, so a throwaway native token was minted with the owner key: **RT05TEST**, policy `29af8adea433b117d8f58c3686f01b39b7cd01cea80c08425340f540`, asset name hex `5254303554455354`, 1000 minted in `c1b9f6e7a8bbd4f04aece9a2c5aeee06d90e5a32a974d43044d84c03f5ae1c97`.

## Lifecycle state diagram

```mermaid
stateDiagram-v2
    [*] --> Created: setup (mint Policy NFT + 2 tADA SpendState, nonce 0)
    Created --> Funded: fund (WalletFunds UTXO, datum)
    Funded --> Funded: agent spend (1 funds UTXO; state nonce+1, windowSpend+=amt)
    Funded --> Frozen: freeze (admin_transition, nonce+1)
    Frozen --> Funded: unfreeze (admin_transition, nonce+1)
    Frozen --> Recovered: owner recover (works while frozen)
    Funded --> Recovered: owner recover (all funds UTXOs, any count)
    Recovered --> Funded: re-fund — wallet is reusable, state UTXO persists
    Funded --> Revoked: policy update, expiry=1
    Revoked --> Revoked: agent spend refused (SDK + validator)
    Revoked --> Frozen: freeze/unfreeze still work (admin ignores policy)
    Revoked --> Recovered: owner recover works (no expiry check)
    Recovered --> [*]: terminal for funds — but the 2 tADA state UTXO NEVER leaves
    note right of Recovered: state UTXO 2 tADA remains at script address, nonce frozen at last value
```

Text form: `Created → Funded ⇄ (Spend | Freeze ⇄ Unfreeze) → Recovered → (re-fund) → Funded …`. Revocation is a side-branch that blocks agent spends but never blocks owner recovery or admin transitions. The state UTXO is created once at setup and is never consumed by recovery — it is the wallet's permanent residue.

## Scenario matrix

| # | Scenario | Wallet | Verdict | Key evidence (tx hashes are Preprod) |
|---|---|---|---|---|
| 1 | Create + immediately recover | W1 | **PASS** | CLI guard `no wallet-funds UTXO to recover`; SDK empty recovery refused at build (`output holds 0 lovelace < 969750 min-ADA`) |
| 2 | Create, fund, spend, recover | W1 | **PASS** | Spend `cda97aba…` (block 5473102); recover `6481cf7d…` returned 19,000,000 lovelace; 0 funds UTXOs left |
| 3 | Freeze and recover | W1 | **PASS** | Freeze `65a3fc13…`; recover-while-frozen `40757a05…` returned 20 tADA; state still frozen, nonce unchanged by recovery |
| 4 | Freeze, unfreeze, spend, recover | W1 | **PASS** | Freeze/unfreeze/spend `7117e6f3…` / recover `2e9f0335…` all confirmed; final unfrozen |
| 5 | Revoke policy + attempt spending | W2 / W9 | **PASS** | Revoke `d076e6e5…` (W9, on-chain expiry=1); SDK refused spend on revoked policy; spend built with fake unexpired policy rejected at submit — validator read the real revoked policy; state nonce unmoved. Freeze-after-revoke `3ac1852d…` (block 5473212) confirmed — `admin_transition` does not consult policy |
| 6 | Expire policy + attempt recovery | W2 / W9 | **PASS** | Recovery after revoke `33cefc58…` (W9) returned 20,000,000 lovelace (expiry=1); funds 1→0, state nonce 0→0. **Recovery does NOT check expiry and does NOT consume the state input** — code claim verified on-chain. State UTXO still operable afterwards (freeze `df18a55c…` + unfreeze on the revoked, recovered wallet) |
| 7 | Recover repeatedly | W3 / W10 | **PASS** | Recover → empty recovery refused at build (0 lovelace < min-ADA); re-fund 5 tADA → recover `cab243cc…` → empty recovery refused again. No double-recovery, no state corruption |
| 8 | Recover with multiple funds UTXOs | W3 / W10 | **PASS** | 2 funds UTXOs (10+10 tADA) recovered in one tx `9efda367…` (W10), recovered=20,000,000. Partial recovery also works: first `83f35069…` (10 tADA, 1 UTXO left), second `bd79…` (10 tADA, 0 left) |
| 9 | Recover with non-ADA assets | W4 | **PASS** | 1000 RT05TEST minted; wallet funded 10 tADA + 400 tokens and 2 tADA + 100 tokens. Spend `c7c6e823…`: change 9 tADA + 400 tokens (tokens conserved through an ADA-only spend). Recover `440813f1…`: 9 tADA + 400 tokens. Recover2 `67d7711d…` (block 5473180): 2 tADA + 100 tokens. Owner RT05TEST = **1000/1000** (verified via Koios `address_assets`). SDK refused a token payment (ADA-only in v1) |
| 10 | Recovery with missing/malformed datum | W5 / W11 | **PASS** | Wrong-datum fund (SpendState datum, nonce 777): recovery refused at build — Mesh: `spend: 1dadbf7b…#0 holds its datum inline, and the datum given is not that datum`. Datum-less fund: recovery refused — `spend: 64f4bef1…#0 holds no datum`. Agent spend on datum-less UTXO refused with the same error. Control recovery of the proper 5 tADA `4efc4e23…` worked; the two bad UTXOs stayed stranded (see § Irrecoverable states) |
| 11 | Recovery with stale state | W8 | **PASS** | (a) Recovery built pre-freeze, submitted after freeze: `6f0a7893…` (block 5473137) landed — recovery ignores state, as designed. (b) Spend `cc1e9aa4…` consumed funds `f47fbd85#0`; a recovery built from the pre-spend snapshot was rejected at submit; funds/state verified intact afterwards. Cleanup recover `3cbd634e…` confirmed. **Side finding:** a pre-built recovery is invalidated by ANY intervening owner tx that consumes its fee/collateral input — see RT-05-01 |
| 12 | Unauthorized recovery | W6 / W12 | **PASS** | All four variants refused, funds intact in every case: (S12d) SDK `inspectOwnerAction` with agent signer → `owner signature required for administrative actions`; (S12a) agent-signed recovery rejected; (S12b) offline-built raw recovery, agent as required signer → **node rejection** (script evaluation: `Spend[1] failed`); (S12c) offline-built raw recovery, owner signer, agent recipient → **node rejection** (`Spend[0] failed`). Owner cleanup recovery `91ba7163…` (block 5473246) returned 20,000,000 |
| 13 | Interrupt recovery during submission | W7 / W13 / W14 | **PASS** | (S13a) Recovery submitted by a short-lived child process, then the parent exited: `c3450072…` (W13, block 5473250) / `88e26533…` (W14) landed; funds left=0. (S13b) Child SIGKILLed 100 ms into submission: W14 recovery `92450cc2…` (block 5473277) landed via identical-bytes resubmit after the kill — exactly one confirmation, no duplicate spend, funds left=0. W13's S13b hit the fee-input contention in RT-05-02; its funds were provably recovered by the subsequent S14 sweep and the killed tx `87d35d3d…` is confirmed **not on chain** (`tx_info` `[]`) |
| 14 | Restart CLI after ambiguous recovery result | W7 / W13 / W14 | **PASS** | Same snapshot submitted twice: #1 `cf2dd061…` (W13, block 5473262) / `4121fdd0…` (W14) on-chain; #2 rejected `All inputs are spent. Transaction has probably already been included` — the ledger, not the CLI, prevents the double-spend. Real CLI binary afterwards: exit=1, `error: no wallet-funds UTXO to recover` (refused-as-empty) |
| 15 | Remaining state UTXO + minimum ADA after recovery | W1 | **PASS** | Post-recovery state UTXO exactly 2,000,000 lovelace, frozen=false, nonce=8 (W1). Wallet reusable after recovery: re-fund + spend `feedc0ed…` worked; final recover `fcc6ff3f…`; final state UTXO still 2,000,000 lovelace. Independent verification confirms **every** finished wallet holds exactly one 2 tADA state UTXO (see § Remaining UTXOs) |

First-attempt records that do NOT reflect wallet behavior (all re-run clean): S11a/S11b W1 (fee-input contention — see RT-05-01), S5c/S6-state W2, S8b/S7b W3, S10 W5 (harness classification bug — see § Methodology), S12b/S12c W6 (local evaluation instead of node rejection), S13a/S13b W7 (submit-child path bug + resubmit gap — both fixed), S9-recover2 W4 (stale Koios read — corrected), S10-wrong-datum W11 (assertion looked in the wrong list — corrected). The raw FAIL/ERROR records are preserved in the log; corrections are appended as `CORRECTION` entries, not overwrites.

## Assets before and after recovery

Owner address `addr_test1qzlljnruv93lchx9saq8fy7hhs6k0v90mt70dezfvujsj3e5wnruztfmfjnuc04uldgsxaxlhsen0fmunr39f663s0dqy2ysz9`, agent `addr_test1qpgqh7yyyk4xqasplmg863sw4pgwca5pjs4tr8sjxp82dtsq04mtka3r34wcjtga9v4a7tn5nm555cycg6ff9eqxrljqhjlke7` (throwaway Preprod keys, shared with RT-02/03/04).

| Asset | Before mission (2026-11-30 ~09:20 UTC) | After mission (~10:30 UTC) | Note |
|---|---|---|---|
| Owner tADA | 9,649 in 38 UTXOs | 9,151.86 | Delta −497.14 is **not** RT-05-attributable: the demo keys are shared with parallel missions RT-02/03/04. RT-05's own locked amounts are itemised below |
| RT05TEST (owner) | 0 (did not exist) | **1000 / 1000** | Minted 1000; 500 funded into W4 across two funds; 500 returned by two recoveries; 0 lost, 0 burned |
| Agent tADA | 10 (funded once, shared) | 232.46 in 25 UTXOs | Shared address — other missions also used it; not RT-05-attributable |

RT-05's own accounting (all verified on-chain): **30 tADA** locked in state UTXOs (15 wallets × 2 tADA, by design) + **20 tADA** stranded in W5/W11 (5 tADA bogus-state + 5 tADA datum-less each, by design — see below) + tx fees (~0.367–0.501 tADA per tx, e.g. S2 spend 501020 lovelace, S2 recover 367635, S3 freeze 374073). Every other funded tADA was returned to the owner by recovery or spent to the owner by legitimate agent spends.

Per-wallet recovery ledger (funds in → funds out; the 2 tADA state UTXO is excluded — it never moves):

| Wallet | Funded | Spent (to owner) | Recovered | Stranded |
|---|---|---|---|---|
| W1 | 20+20+20+20 (S2/S3/S4/S15 cycles) | 1+5 tADA | 19+20+20+20 tADA | 0 |
| W2 | 20 | 0 | 20 (after revoke) | 0 |
| W3 | 10+10, then 10+10, then 5 | 0 | 20+10+10+5 | 0 |
| W4 | 10 tADA+400 RT05TEST; 2 tADA+100 RT05TEST | 1 tADA | 9 tADA+400 tok; 2 tADA+100 tok | 0 |
| W5 | 5 proper + 5 wrong-datum + 5 datum-less | 0 | 5 proper (cleanup) | 5 wrong-datum + 5 datum-less |
| W6 | 20 | 0 | 20 (cleanup) | 0 |
| W7 | 20×4 (S13a/S13b/S14 cycles) | 0 | 20×4 | 0 |
| W8 | 20+20 | 5 | 20+15 | 0 |
| W9 | 20 | 0 | 20 (after revoke) | 0 |
| W10 | 10+10, 10+10, 5 | 0 | 20+10+10+5 | 0 |
| W11 | 5 proper + 5 wrong-datum + 5 datum-less | 0 | 5 proper | 5 wrong-datum + 5 datum-less |
| W12 | 20 | 0 | 20 | 0 |
| W13 | 20×3 | 0 | 20×3 | 0 |
| W14 | 20×3 | 0 | 20×3 | 0 |
| W3-partial | 10+10 (interrupted run) | 0 | 20 (cleanup `3737dd48…`) | 0 |

## Remaining UTXOs (independent verification)

`rt05-verify.mjs` (raw Koios `address_utxos` + `datum_info` resolution, decoded with `decodeSentinelDatum`) read every sentinel address after all runs and cleanup:

| Wallet | Funds UTXOs | State UTXOs (2 tADA each) | Odd UTXOs |
|---|---|---|---|
| W1, W2, W3, W4, W6, W7, W8, W9, W10, W12, W13, W14, W3-partial | 0 | 1 (nonce: W1=9, W4=1, W8=3, W9=4, rest 0) | 0 |
| W5 | 0 | 2 (real nonce 0 + bogus nonce 777, 5 tADA) | 1 datum-less, 5 tADA |
| W11 | 0 | 2 (real nonce 0 + bogus nonce 777, 5 tADA) | 1 datum-less, 5 tADA |

**Total residue: 50 tADA** — 30 tADA in state UTXOs (15 wallets, by design, one per wallet) + 20 tADA stranded in W5/W11 (by design, see below). No wallet retains any recoverable funds. Nonces corroborate the history: W1 nonce 9 (spends + freezes), W9 nonce 4 (freeze/unfreeze cycles on a revoked wallet), W4 nonce 1 (one spend), W8 nonce 3.

## Unauthorized operation attempts

| Attempt | How | Result | Funds intact? |
|---|---|---|---|
| S5a: agent spend on revoked policy | SDK `inspectAgentSpend` | Refused: `agent key expired…` | Yes |
| S5b: spend with fake unexpired policy | Built against a forged policy datum, submitted | **Rejected at submit** — the validator reads the real Policy UTXO via reference input, not the caller's copy | Yes, nonce unmoved |
| S12d: agent signer for recover | SDK `inspectOwnerAction` | Refused: `owner signature required for administrative actions` | Yes |
| S12a: agent-signed raw recovery | Mesh-built, agent key | Rejected (submit) | Yes |
| S12b: agent as required signer | Offline build (`completeSync`, no local eval) + submit | **Node rejection** — script evaluation `Spend[1] failed` (validator `owner_ok` false) | Yes |
| S12c: owner signer, agent recipient | Offline build + submit | **Node rejection** — script evaluation `Spend[0] failed` (validator `all_to_owner` false) | Yes |

No unauthorized operation reached the chain in any form. The two offline-built variants (S12b/c) are the strongest evidence: the rejection came from the ledger's script evaluation, not from SDK-side inspection.

## Irrecoverable states discovered

1. **Datum-less funding — CONFIRMED, permanent in v1.** A UTXO funded to the script address without a datum cannot be recovered (`OwnerRecover` requires a `WalletFunds` datum; Mesh refuses to attach one: `holds no datum`) and cannot be spent as agent funds either. 5 tADA stranded in each of W5 and W11 (10 tADA total). This matches the documented limitation — now verified on-chain, not assumed. There is no recovery path in v1; the funds are locked at the script address forever unless the validator gains a datum-less recovery branch.
2. **Wrong-datum funding (SpendState datum on a funds UTXO) — CONFIRMED, unrecoverable as funds.** The UTXO reads back as a *second SpendState UTXO* (nonce 777) — indistinguishable from a real state UTXO to any reader. `OwnerRecover` refuses it (datum mismatch at build). It is state-shaped, so it also pollutes state reads (any reader sees two states; the harness's own classifier initially miscounted it as "odd"). 5 tADA stranded in each of W5 and W11 (10 tADA total). Consuming it *as state* was deliberately NOT tested (that is RT-01 forged-state territory).
3. **The 2 tADA state UTXO — by design, not a defect.** Every wallet leaves exactly one 2 tADA SpendState UTXO behind after recovery. It is the wallet's permanent residue: the state machine needs a UTXO to exist for future spends/freezes, and recovery intentionally does not consume it (verified: state nonce is untouched by recovery in S3/S6). Cost per retired wallet: 2 tADA. This is acceptable for a demo/hackathon wallet but is a real per-wallet lock-up at scale (15 wallets = 30 tADA here).
4. **No other irrecoverable state was found.** Freeze, revoke, expiry, repeated recovery, multi-UTXO recovery, interrupted submission, and double submission all leave the wallet recoverable and consistent.

## Findings

### RT-05-01 — LOW: pre-signed recovery is invalidated by any intervening owner transaction
A recovery tx built (and signed) before a freeze was rejected at submit with `InsufficientCollateral (DeltaCoin (-8726171570)) (Coin 550838)` + `IncorrectTotalCollateralField`: the intervening freeze had consumed the recovery's fee/collateral input (a large owner UTXO), so the pre-built tx's inputs no longer existed. Recovery validity is coupled to the *owner's* UTXO set, not just wallet funds/state. The CLI always builds fresh, so the normal path is unaffected — but a pre-signed recovery backup (e.g. an emergency recovery tx prepared in advance) is silently fragile: it can be invalidated by any unrelated owner spend. **Mitigation:** never store a pre-signed recovery as a backup; rebuild at recovery time. (First seen W1 S11a; clean re-run W8 S11a with an isolated fee input passed.)

### RT-05-02 — LOW: identical-bytes resubmit after a killed/ambiguous submit can fail on fee-input contention
After a submit-process SIGKILL, the recovery tx `87d35d3d…` (W13 S13b) had not landed; resubmitting the identical bytes failed with `BadInputsUTxO` because a shared owner UTXO used as its fee input had been consumed by parallel work in the meantime. The funds were safe (recovered by the next sweep; the killed tx is confirmed not on chain), but the resubmit path is fragile under shared-UTXO contention. The CLI's `submitTxWithRetry` retries the *identical* signed tx on connection errors — the same fragility applies there. **Mitigation:** on an ambiguous submit result, check the chain; if the tx did not land, **rebuild fresh** (new fee inputs) rather than resubmitting identical bytes. The harness now has this fallback (it was not needed in W14, where the identical-bytes resubmit succeeded).

### RT-05-03 — INFO: datum-less funding permanently strands funds (confirmed)
See § Irrecoverable states (1). 10 tADA stranded across W5/W11. Documented limitation, verified on-chain.

### RT-05-04 — INFO: wrong-datum funding creates a phantom second state UTXO (confirmed)
See § Irrecoverable states (2). 10 tADA stranded across W5/W11. The phantom state (nonce 777) is visible to every state reader and could confuse monitoring that assumes one state UTXO per wallet.

### RT-05-05 — INFO: recovery ignores policy expiry and preserves state (verified, by design)
`owner_recover` performs no expiry check and does not consume the state input (read in `sentinel.ak`, verified on-chain in S6/S3). This is the intended escape hatch — a revoked wallet's funds are always recoverable by the owner — and freeze state survives recovery. Worth stating explicitly because it means revocation is *not* a freeze: it blocks the agent only.

### RT-05-06 — INFO (methodology): Koios balance reads lag the tip by ~75 s
An immediate post-confirmation balance read reported 0 tokens gained for a recovery that `tx_utxos` proves paid 100 RT05TEST to the owner (S9-recover2, first recorded as FAIL, corrected to PASS). Any CLI/monitor logic that reads balances right after submit must poll or wait out the lag, or it will report false failures.

### RT-05-07 — INFO: lost-response ambiguity on setup submit (bounded, unresolved)
The first W2 setup attempt failed 3× with `All inputs are spent…` 7 s apart; whether attempt 1's tx actually landed before the error was returned is unknowable (the pre-submit hash was not logged then; the harness now logs `SETUP-BUILT` hashes). **Bounded exposure:** if it landed, it is a standard fresh wallet holding only a 2 tADA state UTXO + 1 Policy NFT — no funds were ever sent to it, and the owner can recover nothing from it because there is nothing to recover (the state UTXO is the by-design residue). Owner NFT count (39) is consistent with 15 RT-05 setups plus other missions' setups on the shared keys, so the count neither confirms nor rules out the orphan.

## Methodology notes and corrections

- **S9-recover2 (W4):** first recorded FAIL (`owner gained 0 tokens`); corrected to PASS by `CORRECTION` entry — `tx_utxos` on `67d7711d…` proves it consumed `537632bd#0` (2,000,000 lovelace + 100 RT05TEST) and paid the owner 2,000,000 + 100 tokens; owner RT05TEST is 1000/1000. Root cause: stale Koios balance read (RT-05-06). Raw FAIL preserved.
- **S10-wrong-datum (W11):** first recorded FAIL; corrected to PASS by `CORRECTION` entry — the recovery *was* refused at build (datum-mismatch error quoted above) and the bogus UTXO is confirmed still on chain by the S10-control read-back; the harness assertion had looked for the bogus UTXO in the `odd` list, where a SpendState-datum UTXO never appears. Raw FAIL preserved.
- **W1 S11a/S11b:** first-attempt artifact records (fee-input contention, RT-05-01); superseded by clean W8 re-runs. W1's inline blocks remain in the harness as the demonstration of RT-05-01.
- **W2 setup ambiguity:** see RT-05-07. The re-run W2 is a different wallet; the possible orphan is bounded at 2 tADA + 1 NFT.
- **W7 S13a/S13b:** first-attempt ERRORs were harness bugs (submit-child script lived in `/tmp` where repo imports don't resolve; S13b lacked a fresh-rebuild fallback). Both fixed; W13/W14 re-runs are clean.
- **Contention vs wallet verdicts:** any failure whose error is `BadInputsUTxO`, `All inputs are spent`, or `InsufficientCollateral` *before* script evaluation is a ledger-input problem (usually a shared owner UTXO consumed by parallel work), not a validator verdict. Only script-evaluation failures (`Spend[n] failed`) and on-chain confirmations were treated as wallet evidence.

## Reproduction scripts

All under `security/stress/` (repo root `~/workspace/sentinel-wallet/`; run from the repo root; throwaway Preprod demo keys in `.demo-keys/`):

```bash
# Full lifecycle run for one wallet group (repeatable, resumable):
node security/stress/rt05-lifecycle.mjs --only=W1        # S1-S4, S11 (artifact), S15
node security/stress/rt05-lifecycle.mjs --only=W8        # S11 clean re-run
node security/stress/rt05-lifecycle.mjs --only=W9        # S5/S6 clean re-run (revoke)
node security/stress/rt05-lifecycle.mjs --only=W10       # S7/S8 clean re-run
node security/stress/rt05-lifecycle.mjs --only=W11       # S10 clean re-run
node security/stress/rt05-lifecycle.mjs --only=W12       # S12 clean re-run (offline builds)
node security/stress/rt05-lifecycle.mjs --only=W13,W14   # S13/S14 clean re-runs
node security/stress/rt05-lifecycle.mjs --only=W15       # cleanup of orphan wallets
node security/stress/rt05-lifecycle.mjs --only=W9,W10,W11,W12,W13  # the re-run batch

# Independent read-back (raw Koios REST + datum resolution by hash):
node security/stress/rt05-verify.mjs

# Logs:
#   security/stress/rt05-log-2026-11-30.jsonl   (JSONL: RESULT / CORRECTION / FINAL-STATE / WALLET)
#   security/stress/rt05-W*.out                 (per-run stdout)
#   security/stress/rt05-submit-child.mjs       (short-lived submit child for S13)
#   security/stress/rt05-cli-events.jsonl       (monitor events from real-CLI runs)
```

Key harness helpers (all in `rt05-lifecycle.mjs`): `setupWallet` (fresh policy NFT + script address), `fundWallet` (datum modes `funds` / `state` / `none`), `doSpend` / `doFreeze` / `doRecover` (via `attemptTx`: build+sign+submit+confirm with contention retries, spent-ref exclusion, 5 attempts), `buildRawRecover` (Mesh-direct recovery with full signer/recipient control; `opts.offline` makes the *node* reject), `updatePolicy` (replicates `cmdPolicyUpdate`; revoke = expiry 1), `runRealCliRecover` (real CLI binary, isolated `$HOME`, exit code + stderr asserted).

## Limitations / untested

- **RT-01 forged state is out of scope** (separate, stopped line of work). This mission deliberately never planted a forged SpendState UTXO — including not consuming W5/W11's bogus nonce-777 UTXO as state.
- **One agent per wallet** is structural (single `agentPkh` in the 10-field PolicyDatum) and was verified by code + datum shape, not by a live multi-agent attempt. Policy update *can* replace the agent; the lifecycle consequences of an agent rotation were not tested.
- **One funds UTXO per agent spend** is SDK-enforced (`buildAgentSpendTx` takes a single funds UTXO) and was observed (every spend consumed exactly one); a multi-UTXO spend was not attempted because the SDK has no such path.
- **Cooldown / window-cap enforcement** was not re-tested here (covered by RT-01's mock suite); the lifecycle runs used cooldown 0 and spends well under the caps.
- **Mainnet:** nothing here ran on mainnet. All amounts are Preprod tADA on throwaway keys.
- **W2 first-attempt setup:** unresolved whether its tx landed (RT-05-07); bounded at 2 tADA + 1 NFT.
