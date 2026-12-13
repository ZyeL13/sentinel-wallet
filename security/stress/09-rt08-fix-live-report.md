# RED TEAM 09 — RT08 fixes live validation (2026-12-13)

Live Preprod validation of the RT08 fix round applied 2026-12-13:
RT08-F1 (funds-datum owner rewrite → OwnerRecover drain), RT08-F3
(state-UTXO asset stripping), RT08-F4 (negative `window_spend`
initialisation), 05-F1 (phantom-state freeze). Spend validator hash
`233b110f48b2a62cf26e177ab062251bbfceda349e06e6f0eb30da7e`
(previous `ff2b71e1…`).

Harness: `rt09-rt08-fix-live.mjs`. Raw log: `rt09-log-2026-12-13.txt`
+ `.jsonl`. Every outcome verified on-chain via Koios reads, never
from SDK return values alone. Preprod only, throwaway keys.

## Verdict: 6/6 scenarios PASS, 0 violations

| # | Scenario | Result |
|---|---|---|
| S0 | Preflight: blueprint hash == `233b110f…`, owner funded (9,327,821,415 lovelace) | PASS |
| S1 | Setup: dual mint exactly 1 SENTINEL + 1 STATE, fund 30 tADA (maxTx 5, maxWindow 20, cooldown 0). Setup `75b28373…`, policy `1c43684ffbf2b572561850d724c8cd3d78b602557f793111114358ff`, sentinel `addr_test1wqdnmxzfmsxlxzulaq8kuu94nz0je4f0y8turjegs75vj7gscr0x7` | PASS |
| S2 | Honest agent spend 4 tADA via SDK: CONFIRMED `56c3a397…`, nonce 0→1, window 4M, funds 30M→26M, STATE NFT kept | PASS |
| S3 | **RT08-F1 attack**: agent-alone hand-built AgentSpend paying 1 tADA to the owner but rewriting the funds change datum `owner_pkh` to the agent (pre-fix this confirmed, then OwnerRecover drained the rest). **REJECTED at submit** — `ValidationTagMismatch / PlutusFailure` from the node; chain state unchanged (nonce 1, window 4M, funds 26M) | PASS |
| S4 | Freeze/unfreeze round-trip (05-F1 honest path): freeze `7f472b8b…`, unfreeze `b6a2648f…`, nonce 3, STATE NFT kept | PASS |
| S5 | Recovery `d0ce1d6b…`: 26,000,000 recovered; residue exactly 1 UTXO (2 tADA state + STATE NFT); agent pool swept back to owner (`c9de460b…`) | PASS |

## Mock evidence (pre/post fix)

Seven adversarial aiken tests added in `contracts/validators/sentinel.ak`.
Against the **pre-fix** validator: 66 checks, 6 errors — exactly the
six exploit fail-tests were accepted (owner rewrite to agent, owner
rewrite to stranger, foreign funds input, state assets stripped,
negative window_spend, phantom-state freeze); the positive control
(state assets preserved) passed. Against the **fixed** validator:
**66 checks, 0 errors, 0 warnings**; `aiken build` clean; vitest
75/75 (after updating pinned test-address constants for the new hash).

## Fixes (validator level, `contracts/validators/sentinel.ak`)

- **F1**: both AgentSpend runs enforce funds-datum owner continuity —
  spent WalletFunds owner must equal `policy.owner_pkh`, change-output
  owner must equal the input owner.
- **F3**: both AgentSpend runs require full state-UTXO value equality
  (`state_out.value == state_in.output.value`), not lovelace-only.
- **F4**: `agent_spend_state` requires `old_spend >= 0`.
- **05-F1**: `admin_transition` requires the genuine STATE NFT on the
  state input (full-value conservation forces it into the continuation).

## Not live-tested, disclosed

- F3 live leg: setup never places a foreign asset on the state UTXO;
  planting one needs a second minting policy. Mock-proven only.
- F4 live leg: needs a crafted negative-window setup tx. Mock-proven
  only.
- RT08-F2 (datum-hash input dispatch) remains an unsettled hypothesis.
- RT-08 Medium/Low SDK/CLI/monitor findings remain unfixed
  (`08-sol-live-report.md` §3–4).
