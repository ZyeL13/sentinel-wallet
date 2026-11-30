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
found only by executing live (slot-start time, fee-payer change) and
are fixed with regression tests. Nothing in this report claims a
mainnet audit — there is none — and the honest limits are listed at
the end, not hidden.

## Implementation status

| Component | Status | Evidence |
|---|---|---|
| `sentinel.spend` validator (Aiken, Plutus V3) | **Implemented + testnet-verified** | `aiken check` 42 checks, 0 errors, 0 warnings; spend hash `ece174b5…`; authorised spend confirmed on-chain `76351c88…` |
| `policy_mint.mint` one-shot mint policy | **Implemented + testnet-verified** | 6 checks; NFT `d50e4085…` + `SENTINEL` minted on-chain `03bfe686…`, read back via Koios |
| TS SDK: datum codecs, time, inspection (`inspectAgentSpend`, `inspectOwnerAction`) | **Implemented + testnet-verified** | 44 vitest tests; live spends built + evaluated through it |
| TS SDK: tx building (MeshJS 1.9.2 classic `MeshTxBuilder`) | **Implemented + testnet-verified** | Offline builds + live submissions; see run below |
| Admin CLI (`wallet create`, `agent spend`, `policy update`, `freeze`, `unfreeze`, `recover`, read-only cmds) | **Implemented, not live-exercised** | 3 tests green; tx commands build + preview; dry-run by default, `--yes` to submit. The live demo used the SDK directly, not the CLI — CLI live submission is untested. |
| Monitor (SDK vs chain rejections kept distinct) | **Implemented, not live-exercised** | 4 tests green; no live run wired it up yet |
| Agent adapter interface | **Implemented (interface only)** | 2 tests green (reference adapter accept/reject contract); no real framework integrated |
| Docs (ARCHITECTURE / THREAT_MODEL / SECURITY / PROTOCOL) | **Implemented** | Updated with the two live findings |
| Native-asset spends beyond ADA-only | **Not implemented (v1)** | Datum carries `allowed_asset_policies`; validator requires ADA-only external outputs |
| Script-address destinations, multi-agent wallets | **Not implemented (v1)** | VKH destinations only; one agent per wallet |
| Mainnet deployment / third-party audit | **Not done** | Preprod only; mainnet only after audit (stated in README) |

## Test commands and results (2026-11-30)

```sh
cd contracts && aiken check   # 42 checks, 0 errors, 0 warnings
cd contracts && aiken build   # clean; plutus.json v3, compiler v1.1.24+bacbeb3
npm test                      # 53 vitest tests green (sdk 44, monitor 4, cli 3, adapters 2)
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

- **60 tADA stranded (valueless faucet money).** Three demo wallets
  created before the validator fix sit at the old script address
  (hash `b930655e…`); the old compiled code was overwritten before
  `git init`, so those funds cannot be recovered. Lesson: init git
  before funding a script address.
- **Freeze is not instantaneous.** A spend built on the old state and
  included before the freeze confirms is valid. Documented in
  ARCHITECTURE.md; bounded by per-tx + window caps.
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
- **CLI tx commands are untested live** (demo used the SDK directly).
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
