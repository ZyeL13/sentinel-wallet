# Sentinel Wallet — Engineering Report

Date: 2026-11-30. Author: yè (Muse) for zyel. Hackathon: Cardano DevX
(DeFi dApp/protocol track). Submission due 13 Dec 18:00 UTC
(14 Dec 01:00 WIB). Repo: `~/workspace/sentinel-wallet/`.

## Verdict

The wallet works end to end on Cardano Preprod. A policy NFT, a
policy UTXO, a mutable spending-state UTXO and a script-locked funds
UTXO were created on-chain; an agent spent 1 tADA inside policy; an
over-limit spend and a frozen-wallet spend were refused before building;
the owner froze, unfroze and recovered the wallet. Every rule is
enforced by Plutus V3 validators, not by the SDK. Two real bugs were
found only by executing live in the first build (slot-start time,
fee-payer change) and are fixed with regression tests.

**Pre-submission verification (afternoon 2026-11-30) is complete:**
all five priorities zyel set before submission are done and live-verified
— every CLI command exercised on Preprod (15/15 steps), the monitor run
against real transactions including rejections, a real LangChain agent
integrated and spending live, adversarial freeze-race / replay /
double-build attacks all failing on-chain, and a full end-to-end demo
(agent spends, violates policy, is frozen, recovers). The validator is
now v3 (token-conservation hole found by adversarial review, fixed in
both layers). Nothing in this report claims a mainnet audit — there is
none — and the honest limits are listed at the end, not hidden.

## Implementation status

| Component | Status | Evidence |
|---|---|---|
| `sentinel.spend` validator (Aiken, Plutus V3) | **Implemented + testnet-verified (v3)** | `aiken check` 57 checks, 0 errors, 0 warnings; spend hash `a501cc8e…`; authorised spends confirmed on-chain (see runs below) |
| `policy_mint.mint` one-shot mint policy | **Implemented + testnet-verified** | 6 checks; NFT `d50e4085…` + `SENTINEL` minted on-chain `03bfe686…`, read back via Koios |
| TS SDK: datum codecs, time, inspection (`inspectAgentSpend`, `inspectOwnerAction`) | **Implemented + testnet-verified** | 56 vitest tests; live spends built + evaluated through it |
| TS SDK: tx building (MeshJS 1.9.2 classic `MeshTxBuilder`) | **Implemented + testnet-verified** | Offline builds + live submissions; provider hardening: `retryingFetcher` (read retries) + `submitTxWithRetry` (validity + connection retries, 180 s budget) + landed-check on submit failure |
| Admin CLI (`wallet create`, `agent spend`, `policy update`, `freeze`, `unfreeze`, `recover`, `wallet fund`, read-only cmds) | **Implemented + live-exercised 15/15** | 8 tests green; every tx command executed on Preprod in `examples/cli-live-test/run.mjs` — see § Pre-submission verification |
| Monitor (SDK vs chain rejections kept distinct) | **Implemented + live-exercised** | 5 tests green; verified against real transactions incl. SDK and chain rejections (CLI run step 12 + full demo step 8); event log `~/.config/sentinel/events.jsonl` |
| Agent adapter interface | **Implemented (interface only)** | 2 tests green (reference adapter accept/reject contract) |
| LangChain integration (`packages/agent-langchain`) | **Implemented + live-verified** | 4 tests green; real `gpt-6-luna` agent spent 1 tADA on-chain `64d5a910…` and was refused 6 tADA pre-build; full demo green (see below) |
| Docs (ARCHITECTURE / THREAT_MODEL / SECURITY / PROTOCOL) | **Implemented** | Updated with the live findings (v3 conservation, provider hardening, single-UTXO limit) |
| Native-asset spends beyond ADA-only | **Not implemented (v1)** | Datum carries `allowed_asset_policies`; validator requires ADA-only external outputs; non-ADA assets in the wallet are conserved, not spendable |
| Script-address destinations, multi-agent wallets | **Not implemented (v1)** | VKH destinations only; one agent per wallet |
| Mainnet deployment / third-party audit | **Not done** | Preprod only; mainnet only after audit (stated in README) |

## Test commands and results (2026-11-30)

```sh
cd contracts && aiken check   # 57 checks, 0 errors, 0 warnings
cd contracts && aiken build   # clean; plutus.json v3, compiler v1.1.24+bacbeb3
npm test                      # 75 vitest tests green (sdk 56, monitor 5, cli 8, langchain 4, adapters 2)
npm run build                 # tsc clean in all packages
node examples/autonomous-agent/demo.mjs --dry-run   # 6/6 steps, offline
```

Heaviest agent-spend case in `aiken check`: ~1.10M mem / ~359M cpu
steps per run (~10× headroom inside the per-tx budget). Live
evaluation of the authorised spend used 530,325 mem / 185,825,363
steps for one run.

## Live Preprod run (2026-11-30 ~13:33 WIB)

Demo wallets (fresh throwaway Preprod keys, `.demo-keys/`, gitignored):
owner `addr_test1qzlljnruv93lchx9saq8fy7hhs6k0v90mt70dezfvujsj3e5wnruztfmfjnuc04uldgsxaxlhsen0fmunr39f663s0dqy2ysz9`
(`bff94c7c…`), agent `addr_test1qpgqh7yyyk4xqasplmg863sw4pgwca5pjs4tr8sjxp82dtsq04mtka3r34wcjtga9v4a7tn5nm555cycg6ff9eqxrljqhjlke7`
(`500bf884…`). Faucet: 10,000 tADA, tx
`9a4029fa08bfefe6c9ef3f33954eca50bbbe6fd05602fbda79b9f4b7371e8f40`
(verified on-chain via Koios: 1 UTXO, 10,000,000,000 lovelace).
Policy: max 5 tADA/tx, max 20 tADA/window, cooldown 1 h, window 5 d,
expiry +7 d, destination = owner.

| Step | Result |
|---|---|
| UTXO split (seed ≠ collateral) | `ad391199…` confirmed |
| Wallet setup (mint + policy + state) | `03bfe686…` confirmed; sentinel `addr_test1wq7cgvx0sqxvd0rgmums5kty3x7m0gvqxdz2h4mlzea966gg6s2tr`, policy NFT `d50e4085e14d525dfcdbac75c089098f5e9b275e6602c35f0523f1a4` |
| Fund wallet 20 tADA | `6862db3e…` confirmed |
| Fund agent 10 tADA (fees + collateral) | `d5814d1c…` confirmed |
| Authorised agent spend 1 tADA | `76351c88…` confirmed — validator accepted |
| Over-limit spend 6 tADA | Rejected by SDK inspection before building (`exceeds max_tx_lovelace`, + cooldown) |
| Owner freeze | `febdcc8c…` confirmed |
| Spend while frozen | Rejected by SDK inspection before building |
| Owner unfreeze | `2daa8dc3…` confirmed |
| Owner recovery (19 tADA) | `13b1da86…` confirmed |

On-chain state read back after the run (Koios): policy UTXO at the
owner address holds 1 NFT + decodes to the exact policy above; the
sentinel address holds exactly one UTXO, the state:
`{ lastSpendMs: 1796020395000, windowStartMs: 1796020251324,
windowSpend: 1000000, nonce: 3, frozen: false }` — nonce 3 is setup →
spend → freeze → unfreeze; the wallet UTXO is gone (recovered).

## Pre-submission verification (2026-11-30 afternoon)

### Validator v3 — token-conservation hole (adversarial review)

Both AgentSpend runs checked conservation on **lovelace only**: a token
sitting in the wallet UTXO could be silently dropped by the agent
(theft was impossible — external outputs are ADA-only, mint forbidden
— but destruction was not), and the SDK itself built a lovelace-only
change output. Fixed in both layers: the validator now also requires
`without_lovelace(fund_out.value) == without_lovelace(fund_in.value)`
in both AgentSpend runs, and the SDK carries the funds UTXO's non-ADA
assets through the spend change output and the recovery output
(`nonLovelaceAssets` / `sumNonLovelaceAssets`). 15 new aiken tests
(token dropped / preserved / partly dropped; replay via
`new_last != validity lower bound`; understated `window_spend`;
tampered `window_start`; agent freezing via spend; split payments over
cap; two state inputs; two funds inputs; state owner changed; freeze
tampering `window_spend`; unfreeze by agent; freeze/recover with mint)
+ 3 SDK tests (token carry-through in spend/recovery change outputs;
double-build race model). `aiken check` now **57 checks, 0 errors,
0 warnings**; new spend validator hash **`a501cc8e…`** (code len 4066).
Mesh↔Aiken cross-verification re-run for the new code (applied hash
`f45f7cb6…` for test policy `aa`×28).

### CLI live test — 15/15 on Preprod (wallet #5, validator v3)

Runner `examples/cli-live-test/run.mjs` (state-aware, re-runnable;
log `run-2026-11-30.log`). Wallet #5:
`addr_test1wrf837308khq7scfegye8ff6yu8mccgent5295mv2qw28qgp8w3rs`,
setup `5ff8eb08…` (policy: max_tx 5 tADA, max_window 20 tADA,
destinations [owner], expiry 2030-01-01, cooldown 60 s, window 5 d).
Final run passed all 15 steps (~15:18 WIB):

| Step | Result |
|---|---|
| 1. wallet create (reused) | existing wallet #5 |
| 2. fund 100 tADA + agent 10 tADA | wallet funding `ec1879e5…`, agent funding `e54d0ccf…` |
| 3. status + policy show | max_tx 35 tADA read back |
| 4. agent spend 1 tADA | `a27d89d2…` confirmed |
| 5. spend 36 tADA (over max_tx) | SDK rejection (max_tx) |
| 6. policy update max_tx → 40 tADA, max_window → 200 tADA | `16b0e82b…` confirmed |
| 7. spend 36 tADA (new limit) | `62fadc47…` confirmed |
| 8. freeze | `e06f9498…` confirmed, frozen=true |
| 9. spend 1 tADA while frozen | SDK rejection (frozen) |
| 10. unfreeze | `966fe60f…` confirmed |
| 11. spend 1 tADA | `f125a197…` confirmed |
| 12. history (monitor) | counts match the live run (delta over baseline) |
| 13. recover | `edc1fb65…` confirmed, funds 0 |
| 14. policy update --revoke | `919c1a2f…` confirmed, expiry_ms 1 |
| 15. chain read-back | 2 UTXOs (state only, funds recovered) |

### Monitor — live, against real transactions

The monitor log (`~/.config/sentinel/events.jsonl`) accumulated 158
events by the end of the day: spends accepted-sdk 19, submitted 16,
confirmed 16; rejected sdk 15, chain 2; other txs submitted 31,
confirmed 31, rejected-chain 1. SDK rejections and chain rejections
are recorded as different kinds and were verified distinct: the CLI
run's step 12 asserts the monitor delta over the run's baseline, and
the full demo's step 8 asserts the delta of its own harness-marked
events. One subtlety verified in code: `findPolicyUtxo` runs OUTSIDE
the spend try/catch, so a read failure (e.g. "policy NFT UTXO not
found") throws before any event is recorded — read failures do not
pollute the monitor with fake `spend_rejected_sdk` events.

### LangChain integration — real agent, live spends

`packages/agent-langchain/`: `sentinel_spend` DynamicStructuredTool
wrapping the SDK (structured `{ok:false, rejected:true, stage, reasons}`
on refusal, never rewrites a rejected request), `LangChainSentinelAdapter`
implementing the framework interface, LangGraph `createReactAgent` +
`ChatOpenAI` at Coarena `gpt-6-luna`. Live-verified on Preprod:
setup `f65e1c39…` (sentinel
`addr_test1wznh5f5ytdwfg230sfzxduexvrg6zs7ksl3uagzqvh39y4s0q294c`,
policy NFT `918f479c…`); LLM spend 1 tADA `64d5a910…` CONFIRMED
(block 5,472,764; read-back nonce 1, windowSpend 1,000,000); LLM
over-limit 6 tADA → structured SDK rejection, nothing submitted,
state unchanged. Note: the agent package anchors validity 30 slots
behind the Koios tip (`tipAnchoredValidityMs`) — a different fix for
the same OutsideValidityInterval problem the SDK solves with
submit-retry; both are live-proven.

### Adversarial live tests — all three attacks failed on-chain

Runner `examples/adversarial-live/run.mjs` (own wallet
`addr_test1wqwzp7e0gzzk0k36cngzzvm5lmvs65tl73v09kgy9u0t3scljqdyu`,
20 tADA, cooldown 60 s). ALL PASSED:

| Attack | On-chain outcome |
|---|---|
| Freeze race — spend built pre-freeze, submitted after freeze confirms | Rejected (`BadInputsUTxO` — the freeze consumed the state UTXO) |
| Replay — confirmed spend `348aa991…` resubmitted byte-identical | Rejected (`All inputs are spent`) |
| Double-build — two spends from the same state snapshot | A `e72bd14e…` confirmed, B rejected (`All inputs are spent`) |
| Recover + read-back | `bfb52ffb…`, 18 tADA recovered; nonce 4, windowSpend 2,000,000, unfrozen |

### Full demo — LangChain agent, freeze, recover (transcript)

Runner `examples/full-demo/run.mjs`; transcript
`examples/full-demo/transcript-2026-11-30.md`. ALL STEPS PASSED
(~15:39 WIB). Wallet
`addr_test1wpe22y0y7l4206dlx0xzs66525rckmye66q2hft0w6rwgpgqk0v6f`,
setup `747c14b4…`, funding `1f94480c…`:

| Step | Result |
|---|---|
| 1. Agent pays 1 tADA | `6bd1b22e…` confirmed |
| 2. Agent tries 6 tADA (over max_tx 5 tADA) | SDK rejection, nothing submitted |
| 3. Owner freezes (CLI) | `96a5f769…` confirmed |
| 4. Agent tries 1 tADA while frozen | SDK rejection ("wallet is frozen") |
| 5. Owner unfreezes (CLI) | `5d333eb1…` confirmed |
| 6. Agent pays 1 tADA | `9aeed113…` confirmed |
| 7. Owner recovers 18 tADA (CLI) | `00ce580c…` confirmed |
| 8. Monitor + chain read-back | nonce 4, frozen false, wallet 0; 1 UTXO (state only) |

### Provider hardening — three failure modes hit live, all fixed

1. **Read flake (Koios).** `fetchAddressUTxOs` intermittently
   returned `[]` for addresses holding UTXOs (~1 in 5 reads for a few
   minutes; direct Koios REST stayed consistent). Fix:
   `retryingFetcher` (`packages/sdk/src/fetch.ts`) — retries reads on
   throw OR empty result (3 attempts, 3 s apart); a total outage still
   throws (never disguised as an empty address). Wired into the CLI,
   the LangChain package, and all example runners. 4 tests.
2. **Submit: validity interval + connection errors.** The Koios node's
   tip lagged wall-clock time by ~75 s, so a freshly built tx was
   "not yet valid" at submit time; a separate submit failed with
   `TxSubmitConnectionError` (node socket briefly unreachable). Fix:
   `submitTxWithRetry` (`packages/sdk/src/submit.ts`) — retries the
   identical signed tx on validity-interval or connection/transport
   errors (default 180 s budget, 5 s interval; the 60 s first budget
   expired just before the interval opened, which is why the budget
   is 180 s). Other errors fail immediately. Plus a landed-check in
   the CLI: on submit failure it waits up to 60 s for confirmation
   before recording a chain rejection, so a tx that landed despite a
   dropped response is not reported as rejected.
3. **Largest-UTXO selection.** The CLI and the LangChain adapter took
   `walletUtxos[0]` — provider list order is oldest-first, so a 31
   tADA spend failed with a 100 tADA UTXO sitting in the same wallet.
   Fix: `largestWalletUtxo` in both packages (spend from the largest
   funds UTXO), 3 tests. The validator still consumes exactly one
   funds UTXO per spend — see Known issues.

### Bugs found live in this phase (all fixed, with regression tests)

3. **`freeze --yes` parse bug (CLI).** The parser treated the second
   token as a subcommand unconditionally, so `freeze --yes` failed
   with `unknown command: freeze --yes`. Fixed with an exported pure
   `parseCommand` (a token starting with `-` is a flag, not a
   subcommand); 5 CLI tests now (was 3).
4. **Datum-less funding strands funds (operator error, now guarded).**
   The CLI-test runner's first funding sent 25 tADA to the sentinel
   address WITHOUT the WalletFunds datum — permanently stranded (the
   validator fails on a datum-less input, so no spend or recovery can
   consume it). The `wallet fund` command exists precisely to prevent
   this; it attaches the datum. Total stranded is now 85 tADA (60 +
   25), all valueless faucet money, disclosed in Known issues.
5. **Custom `--task` dropped the payment address (LangChain CLI).**
   `--to`/`--amount` only appeared in the default task text, so a
   custom `--task` left the model with no address — Luna invented the
   placeholder `addr_test1_owner` and the tool rejected it (bech32).
   Fixed in `run.ts`: the concrete payment details are always
   appended to any task (`use exactly these … do not substitute`).
6. **Monitor step-8 assertion (full-demo harness).** The harness
   asserted global history counts against a cumulative log (158
   events by then). Fixed: step 8 asserts the delta of its own
   harness-marked events over a startup baseline.

## Bugs found live (both fixed, with regression tests)

1. **Slot-start time.** The ledger converts `invalidBefore` to the
   START of the enclosing slot; the SDK used raw `Date.now()` as the
   spend instant, so `new_last_spend_ms == validity lower bound`
   failed on-chain. Fixed in `txbuild.ts` (`slotStartMsOf`); the spend
   instant is the slot-start time. Aiken mocks never caught it because
   they set the validity range directly in ms.
2. **Fee-payer change counted as a payment.** The validator counted
   every non-wallet output as spend, including the agent's ~9.8 tADA
   fee change — breaking the destination allow-list and the per-tx
   cap. Fixed in the validator: `spend_outputs` excludes outputs
   paying the agent's own key, and a new wallet-conservation check
   (exactly one `WalletFunds` output = `funds_input − spend`, state
   lovelace conserved) makes the exclusion safe. Five new adversarial
   tests; the mock base tx now carries a `WalletFunds` change output
   and an agent change output, matching the real builder.

## Known issues and honest limits

- **85 tADA stranded (valueless faucet money).** 60 tADA in three demo
  wallets created before the validator fix sit at the old script
  address (hash `b930655e…`); the old compiled code was overwritten
  before `git init`, so those funds cannot be recovered. Plus 25 tADA
  in wallet #5, stranded by a datum-less funding tx (`45f39a0a…`,
  2026-11-30 ~13:58 WIB) — a plain transfer to the script address
  without the WalletFunds datum can never be spent or recovered. The
  `wallet fund` CLI command exists to prevent this. Lesson: init git
  before funding a script address, and never fund a script address
  without its datum.
- **Single funds UTXO per spend.** The validator consumes exactly one
  WalletFunds UTXO per agent spend (two funds inputs fail by design),
  so a spend cannot exceed the largest single funds UTXO even when
  the wallet's total balance is higher. Off-chain mitigates by always
  spending from the largest UTXO (`largestWalletUtxo`); multi-UTXO
  spends would need a validator change (conservation over summed
  inputs) and are post-hackathon work.
- **Recovery leaves the 2 tADA state UTXO behind.** `buildRecoverTx`
  sweeps only WalletFunds UTXOs; the state UTXO's 2 tADA min-ADA stays
  locked at the sentinel address per retired wallet. A state-sweeping
  recover variant is post-hackathon work.
- **Freeze is not instantaneous.** A spend built on the old state and
  included before the freeze confirms is valid. Documented in
  ARCHITECTURE.md; bounded by per-tx + window caps. The freeze-race
  live test proves the post-freeze case: a stale spend submitted
  after the freeze confirms is rejected on-chain.
- **MeshJS classic `MeshTxBuilder` is `@deprecated` in 1.9.2** (still
  fully functional; every call verified against the installed `.d.ts`).
  Migration to the parts-based `TxBuilder` is post-hackathon.
- **Koios does not implement `fetchCostModels`** — Mesh falls back to
  default cost models with a warning during builds. Evaluation still
  runs against the real ledger rules.
- **Mesh vs Aiken mint-policy-id divergence.** For the same seed,
  Mesh and Aiken derive different policy ids (Mesh encodes the
  constructor param with an indefinite-length CBOR array, one extra
  `ff` byte). The SDK always uses its own derived id — the one the
  ledger actually mints under, confirmed by reading the NFT back from
  chain. Full analysis in the `policyMintScript` doc comment.
- **No `aiken tx simulate` run; no mainnet execution; no audit.**
  `aiken check` proves validator logic on mock txs; Preprod proves
  the real path for the demo scenario only.
- **Single agent, ADA-only, VKH destinations** in v1.
- **Demo keys are throwaway Preprod-only** (`.demo-keys/`, mode 0600,
  gitignored) — never reuse on mainnet.

## Reproduce

```sh
npm install
cd contracts && aiken check && aiken build
npm test && npm run build
node examples/autonomous-agent/demo.mjs --dry-run   # no keys, no network
# Live: generate keys (node keygen.mjs), fund the owner address from
# the Preprod faucet, then:
SENTINEL_OWNER_MNEMONIC="$(cat .demo-keys/owner.mnemonic)" \
SENTINEL_AGENT_MNEMONIC="$(cat .demo-keys/agent.mnemonic)" \
  node examples/autonomous-agent/demo.mjs --live [--yes]
```
