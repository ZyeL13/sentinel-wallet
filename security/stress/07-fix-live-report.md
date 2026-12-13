# RT-07 — Live Preprod Validation of the State-NFT Fix

**Date:** 2026-11-30, 21:02–21:22 WIB (14:02–14:22 UTC)
**Code under test:** Sentinel Wallet fix phase (HEAD `42b0ccc` + uncommitted fix in 7 files), new spend hash `ff2b71e1949c66dc1d51ab8bb32d67bb281c3f9e5be8d41ee0215712`
**Harness:** `security/stress/rt07-fix-live.mjs` (661 lines) · Log: `security/stress/rt07-log-2026-11-30.txt` + `.jsonl` · Follow-up sweep: `security/stress/rt07-sweep2.mjs`
**Network:** Cardano Preprod only. No mainnet. No production code modified. No mnemonic or private key is printed anywhere in this report or the logs.

## Verdict

| Finding | Verdict |
|---|---|
| **RT-01 (CRITICAL, mock-proven)** — forged SpendState resets window/nonce | **FIX CONFIRMED LIVE (partial leg).** Dual mint verified on-chain (exactly 1 SENTINEL + 1 STATE, same setup tx) and exactly **one** UTXO in existence carries the STATE token — the genuine SpendState UTXO. The planted-state spend itself was **NOT** attempted live (standing safety boundary, see §6). The validator-side rejection of a no-NFT state input stands as mock-proven (stress S1, now a fail-test). |
| **RT06-01 (HIGH, live-proven)** — mixed-redeemer accounting hole (L2a) | **FIX CONFIRMED LIVE.** The exact L2a attack tx (funds `AgentSpend` + state `OwnerFreeze`, both signatures) was **REJECTED_AT_SUBMIT** by the node with a Plutus script failure; chain state unchanged across two reads 60 s apart. |

**All 6 scenarios DONE. No policy violations. 0 successful bypasses.**

## Wallet under test

| Item | Value |
|---|---|
| Owner (demo key, shared) | `addr_test1qzlljnruv93lchx9saq8fy7hhs6k0v90mt70dezfvujsj3e5wnruztfmfjnuc04uldgsxaxlhsen0fmunr39f663s0dqy2ysz9` |
| Run agent (fresh key per run) | `addr_test1qqkqs7zc32x0zttms5avnxj0n2anqjgrnnfqphqfxyz2405m3myv555krxhwgudmanjesrwefacvfff6txm4nw58zw0sssfvug` (mnemonic saved to `security/stress/.rt07-agent.mnemonic`, 0600 — never print) |
| Policy | maxTx 5,000,000 · maxWindow 5,000,000 · cooldown 0 · window 86,400,000 ms (24 h) · expiry +7 d · allowedDestinations [owner.pkh] |
| Funding | 20,000,000 lovelace |
| Policy id | `805316cd7c1a856765589786d42a236b8d117a2e7b927ecb98633684` |
| Sentinel address | `addr_test1wp9pd605e75fkrlfkqemd996s5cd6eypx0taafw8nnxyapcdqp3aq` (matches NEW-code derivation, not the old `addr_test1wq0ve…`) |

## Scenario results

| # | Scenario | Outcome | Tx hash(es) | Build / submit+confirm |
|---|---|---|---|---|
| S0 | Preflight | PASS — blueprint spend hash `ff2b71e1…` OK; tip block 5473887; owner 9,332,454,742 | — | 3 s |
| S1 | Setup + dual mint | PASS — setup + funding confirmed; 1 SENTINEL on Policy UTXO, 1 STATE on SpendState UTXO; `asset_info` total_supply = 1 for both, minting_tx = setup tx; `asset_txs` = 1 tx each | setup `7c155d3d8679f68cebd426203fd446dad06c9f8b9feba17a684dafba2d9500d9` · funding `8bcaa33970f010a54436cecfc8f120061acbb159575ee9826204ae22d3b1e017` · agent pre-split `cb055d90c8ed2cc478be4e0b7fd2b5d425abe7de99edb6d13daf9f39d92b00cf` | setup 13 s · funding 39 s · pre-split 80 s |
| S2 | STATE uniqueness (read-only) | PASS — Koios `asset_utxos` for STATE returns **exactly 1 UTXO** == SpendState UTXO `7c155d3d…#1` (2,000,000 lovelace @ sentinel address) | — | 1 s |
| S3 | Honest spend 4 tADA | PASS — confirmed; nonce 0→1, windowSpend 0→4,000,000, frozen false, funds 20M→16M, STATE NFT kept on new state UTXO | `9f337320d62b986199e6e33038177f9184b9ac7d8376da07ae1bfffdc98709d1` | build 1,637 ms · submit+confirm 13 s |
| S4 | L2a mixed-redeemer retry | **PASS — REJECTED_AT_SUBMIT in 929 ms** (see §1). State unchanged across two reads 60 s apart: nonce 1, windowSpend 4,000,000, frozen false, funds 16,000,000, STATE NFT kept | — (no hash; never submitted to the ledger) | build ~2.8 s · reject 929 ms |
| S5 | Freeze round-trip | PASS — freeze confirmed (nonce 2, frozen true, NFT kept); unfreeze confirmed (nonce 3, frozen false, NFT kept) | freeze `3bc40b01f80e92b62eccf7e1aa629c145b2424f7e5a31ef887843e2f36a68d50` · unfreeze `337cdfd44cf5e3f37baf3a4101712005065c6242f7ea3d5abef56d8415dc4b01` | freeze 27 s · unfreeze 26 s |
| S6 | Recovery + cleanup | PASS — 16,000,000 recovered (matches SDK claim); residue exactly 1 UTXO (`337cdfd44…#0`, 2,000,000 lovelace + STATE NFT unit `805316cd…5354415445:1`); agent sweep + follow-up sweep2 returned all agent funds to the owner (see §4) | recovery `457c8a408f0de18bb07007a57710d0613b6d1a977540207a68dec1286d336f61` · sweep1 `81fc11aeba602dbce52d43d5a9ddeeb47ed255e3c68584ad7390027af9ec4b73` · sweep2 `b93fa68e0cb5a88e972b332e25d5a9d84185e63dabc05bd55c3950b9ee3f8040` | recovery 5 s · sweep1 4 s · sweep2 confirmed 14:22:25 UTC |

Final chain state (independent fresh Koios reads, 14:17 UTC, re-verified after sweep2): sentinel address holds exactly **6 txs** (setup, funding, honest spend, freeze, unfreeze, recovery — **no mixed tx**) and exactly **1 UTXO** (2,000,000 lovelace + 1 STATE). Agent balance **0**. Owner balance **9,327,821,415** (see §4 for the closed accounting).

## 1. S4 — the L2a mixed-redeemer retry (RT06-01 proof)

The attack tx was built exactly as in RT-06 L2a: funds UTXO input with redeemer `AgentSpend` for a 2,000,000 spend (4,000,000 already spent in the 5,000,000 window), state UTXO input with redeemer `OwnerFreeze`, signed by both agent and owner, valid range set to a current slot.

**Node rejection (verbatim, as recorded in the log):**

```
REJECTED_AT_SUBMIT in 929ms:
ConwayUtxowFailure (UtxoFailure (UtxosFailure
  (ValidationTagMismatch (IsValid True)
    (FailedUnexpectedly (PlutusFailure "The PlutusV3 script failed:
    Base64-encoded script bytes: ..." )))))
```

(The PlutusFailure payload continues with the base64 validator bytes; the log truncates it at 500 chars via `shortErr`. The head of the error — `ValidationTagMismatch (IsValid True) (FailedUnexpectedly …)` — is the node's statement that the tx was submitted with `isValid = true` and the script failed on evaluation, i.e. a genuine ledger-level script rejection, not a fee/format/UTXO error.)

**State after rejection (two reads, 60 s apart, identical):** nonce 1, windowSpend 4,000,000, frozen false, funds 16,000,000, stateHasNft true. The 2,000,000 uncounted spend did not land; the wallet was not frozen by the attack.

### 1a. Two superseded S4 attempts (recorded, not counted as passes)

1. **First attempt (14:06 UTC) — build-time rejection, NOT a submit rejection.** `MeshTxBuilder.complete()` threw `spend: script evaluation failed: Spend[0] failed: Error evaluated script: 4a16e9f4cfa89b0fe9b033b694ba8530dd648133d7dea5c79ccc4e87 …` — Mesh's default offline evaluator (local WASM Plutus evaluator) ran the validator at build time and it failed, so no tx was ever submitted. The harness treated the build error as a scenario error and aborted. Chain state verified unchanged immediately after (sentinel address: exactly 3 txs, balance 18,000,000).
2. **Resume attempt 1 (14:09 UTC) — fee-0 rejection, NOT proof.** Built with `completeSync()` to dodge the offline evaluator; the node rejected it with `FeeTooSmallUTxO (supplied: Coin 0, expected: Coin 474132)` + `NotAllowedSupplementalDatums` — `completeSync()` emits fee 0, so the node rejected the tx **before evaluating any script**. The run was killed (SIGTERM) before writing an S4 RESULT so this could not be recorded as a pass; a NOTE line in the log marks it SUPERSEDED.
3. **Resume attempt 2 (14:11 UTC) — the genuine proof.** Built with `complete()` + `evaluator: null` in the MeshTxBuilder options (disables build-time evaluation; fee still computed from the declared ex-units, witnesses well-formed, so the **node** evaluates at submit). The S4 guard was also extended: `FeeTooSmallUTxO` / `SupplementalDatums` rejections count as "not proof" (retry once, then UNTESTED) rather than a pass. This is the rejection quoted above.

### 1b. Honest limit on the S4 live proof

The node's rejection directly demonstrates the **freeze run's** `no_funds_spent` gate firing first: in redeemer order the state input is `Spend[0]` (state UTXO ref `7c155d3d…#1` sorts before funds UTXO ref `8bcaa339…#0`), so the evaluator hits the freeze run — which forbids any funds input — before the wallet run's redeemer lock is ever reached. The **wallet-run redeemer lock** (`state input's redeemer == AgentSpend`) is proven at mock level only: stress S9 isolates it by invoking the wallet run directly with the `OwnerFreeze` redeemer recorded. A single mixed tx cannot isolate the wallet-run gate live, because any tx carrying a funds input fails the freeze run first. What the live proof establishes is the property that matters: **the L2a tx as a whole is rejected by the ledger, and the 2,000,000 uncounted spend does not land.**

## 2. S1/S2 — dual mint + STATE uniqueness (RT-01 live leg)

- Setup tx `7c155d3d…` mints exactly **1 SENTINEL + 1 STATE** (`asset_info`: both `total_supply = 1`, `minting_tx` = setup tx; `asset_txs`: 1 tx each). The one-shot `policy_mint` validator guarantees no second mint of either token under this policy id.
- Policy UTXO (owner address) carries 1 SENTINEL; SpendState UTXO (sentinel address) carries 1 STATE.
- Koios `asset_utxos` for the STATE unit returns **exactly 1 UTXO** — the genuine SpendState UTXO `7c155d3d…#1`. There is no second STATE token anywhere on Preprod under this policy id, so no forged state UTXO can carry the token. This is the live leg the mock alone cannot prove.
- The script address matches the NEW-code derivation (spend hash `ff2b71e1…`).

## 3. S3/S5 — honest paths still work after the fix

- Honest spend confirms and updates nonce/windowSpend exactly as specified; the STATE NFT is carried forward on the new state UTXO (the `nonLovelaceAssets` forwarding in `buildAgentSpendTx` works live).
- Freeze + unfreeze both confirm and keep the NFT (the `buildFreezeTx` forwarding works live). No funds moved in either admin tx.

## 4. Funds accounting (closed, exact)

Owner balance: **9,332,454,742** (S0, 14:02 UTC) → **9,327,821,415** (after sweep2, 14:22 UTC) = **−4,633,327** = **2,000,000** residue (state UTXO, by design) + **2,633,327** total fees. Exact match, no unexplained remainder.

Per-tx fees (Koios `tx_info`): pre-split 188,161 · setup 214,977 · funding 168,801 · honest spend 521,798 · freeze 406,232 · unfreeze 406,045 · recovery 384,387 · sweep1 165,281 · sweep2 177,645. Total 2,633,327.

**The 34,478,202 gap, found and closed.** The first final check showed owner 9,293,520,858 — a −38,933,884 delta against an expected −4,455,682. Investigation (per-tx `tx_info` + `address_txs` in the window + fresh balance reads) showed:
- No other tx touched the owner address in the window — all 8 txs were ours.
- The S6 agent sweep (`81fc11ae…`) only moved **one** 5 tADA UTXO (`total_output` 4,834,719). Mesh coin selection with no explicit output picks the minimum UTXO(s) needed to cover the fee, so 7 agent UTXOs (6× 5,000,000 pool + 4,478,202 S3 change = 34,478,202) were never selected.
- **No funds were lost.** A follow-up sweep (`rt07-sweep2.mjs`, explicit output of total − 1,500,000 forcing all-UTXO selection) returned 34,300,557 to the owner in tx `b93fa68e…` (fee 177,645; confirmed 14:22:25 UTC). Agent balance is now **0**. (The first sweep2 attempt failed on the same Mesh fee-slack class seen in RT-02 S1 — a 500,000 buffer leaves change below Mesh's 969,750 minimum; a 1,500,000 buffer fixed it. Both output and change go to the owner, so the buffer size is immaterial.)

Cross-check: the 14:11 UTC owner balance (9,273,882,803) matches the expected value computed from the S0 balance minus pre-split, setup, funding and plus the S3 payment, to the lovelace.

## 5. Environment notes

- **Stale SDK dist caught before the run:** `@sentinel-wallet/sdk` resolves via symlink to `packages/sdk/dist/index.js`, and dist was built 2026-11-30 08:43 — **before** the fix (0 matches for `STATE_TOKEN_NAME_HEX`). Rebuilt with `npm run build` in `packages/sdk` (tsc); dist now contains the fix. `git status` unchanged (dist is ignored). The run therefore genuinely exercised the new code — verified again by the S0 blueprint-hash check and the new sentinel address derivation.
- Mesh's `complete()` uses a default offline evaluator (`OfflineEvaluatorScalus`, local WASM Plutus evaluator) that evaluates scripts at **build** time; `completeSync()` is not a substitute (emits fee 0 + supplemental datums). The working combination for submitting a deliberately-failing script tx is `complete()` + `evaluator: null`.
- Koios tip lag (~75 s) was handled by the SDK's retrying fetcher and by re-reading state after a 60 s pause where a verdict depended on it.

## 6. Honest limits

1. **Planted-state live test NOT performed.** The live proof of RT-01's core claim (a forged state UTXO **without** the NFT being rejected on-chain) was not attempted: it remains under the standing safety boundary set on 2026-11-30 (the live plant proof was refused then and was explicitly out of the authorized RT-07 scope). What is proven live is the **uniqueness leg** — exactly one STATE token exists, so a forged state UTXO cannot carry it — and what is proven at mock level is the **validator leg** — a no-NFT state input fails (stress S1, now a fail-test, 84/84 checks). Together they close RT-01 to the extent live testing was authorized; the residual gap is a live submit of a forged-state tx, which would only re-confirm what the uniqueness result already entails.
2. **S4 isolates the freeze run, not the wallet-run redeemer lock** (§1b). The wallet-run lock is mock-proven (stress S9).
3. **Single-wallet, single-run scope.** One fresh wallet, one L2a retry, one freeze round-trip. No concurrency, no monitor/CLI coverage in this run (those are RT-02/RT-04/RT-06 territory, already reported).
4. **Residue:** exactly the 2 tADA SpendState UTXO (+ 1 STATE NFT) remains at the sentinel address, by design — recovery leaves the state UTXO behind (documented known limit). Nothing else is stranded: agent balance 0, all 20 tADA funding accounted for (4 tADA spent to the owner, 16 tADA recovered).

## 7. Files

- Report: `security/stress/07-fix-live-report.md` (this file)
- Harness: `security/stress/rt07-fix-live.mjs` · follow-up sweep: `security/stress/rt07-sweep2.mjs`
- Logs: `security/stress/rt07-log-2026-11-30.txt` + `security/stress/rt07-log-2026-11-30.jsonl` (includes the post-run accounting note and the two superseded S4 attempts)
- Agent mnemonic: `security/stress/.rt07-agent.mnemonic` (0600, gitignored — never print)

## 8. Bottom line

Both submission blockers now have live evidence behind the fix:

- **RT-01:** dual mint 1+1 verified on-chain; exactly one STATE UTXO exists (the genuine one). A forged state cannot be funded with the token.
- **RT06-01:** the exact L2a mixed-redeemer tx is rejected by the ledger (`ValidationTagMismatch`, Plutus failure), state unchanged, no uncounted spend.

The remaining gaps are the two honest limits above (§6.1–6.2): the planted-state live submit (excluded by the standing safety boundary) and the wallet-run redeemer lock (mock-proven). Submission remains zyel's call; the window opens 10 Dec 12:00 UTC.
