# Sentinel Wallet

**Autonomous AI agent spending authority on Cardano.**

An AI agent gets a restricted hot key that can execute transactions only
inside a policy the owner wrote. The owner keeps a cold key for admin,
policy updates, emergency freeze and recovery. Every spending rule is
enforced by Plutus V3 validators (Aiken) — the SDK can inspect and refuse
bad proposals, but it cannot authorise anything the validator rejects.

Built for **Cardano DevX** (DeFi dApp/protocol track). Preprod first;
mainnet only after a third-party audit.

**Team:** zyel ([@ZyeL13](https://github.com/ZyeL13)), solo.
**History, honestly:** the first build was completed and live-verified
on Preprod on 2026-11-30, then put through eight adversarial red-team
rounds (RT-01…RT-08, evidence in `security/stress/`). The fixes for
the last findings landed 2026-12-13 (see Security below). This project
was **not** scaffolded with cardano-init and does not use
ContractsLibrary — it is a hand-built Aiken + MeshJS monorepo.

## Status (2026-12-13)

| Piece | State |
|---|---|
| Aiken validators (`contracts/`) | Done — `aiken check` **66 checks, 0 errors, 0 warnings**; `aiken build` clean; spend hash `233b110f…`, policy-mint hash `1e6c8266…` |
| TS SDK core + tx builder (`packages/sdk`) | Done, `tsc` clean, **56 vitest tests green** (incl. slot-start + token-carry-through regression tests; `retryingFetcher` + `submitTxWithRetry` provider hardening) |
| Monitor (`packages/monitor`) | Done, 5 tests green — live-verified against real txs incl. SDK vs chain rejections |
| Agent adapter interface (`packages/adapters`) | Done, 2 tests green (reference adapter: accept/reject contract) |
| LangChain integration (`packages/agent-langchain`) | Done, 4 tests green — real `gpt-6-luna` agent spent 1 tADA on-chain `64d5a910…`, over-limit 6 tADA refused pre-build |
| CLI (`packages/cli`) | Done, 8 tests green — read-only + tx commands (`wallet create`, `wallet fund`, `agent spend`, `policy update`, `freeze`, `unfreeze`, `recover`); dry-run preview by default, `--yes` to submit; **live-exercised 15/15 steps on Preprod** |
| Preprod end-to-end (real txs) | **Done 2026-11-30 ~13:33 WIB** — full demo green on Preprod: setup `03bfe686…`, funding `6862db3e…`, authorised 1 tADA spend `76351c88…`, over-limit + frozen spends rejected pre-build, freeze `febdcc8c…`, unfreeze `2daa8dc3…`, recovery of 19 tADA `13b1da86…`. State after demo read back from chain: nonce 3, windowSpend 1,000,000, frozen false. See `docs/ENGINEERING_REPORT.md`. |
| Pre-submission verification (afternoon) | **Done 2026-11-30 ~15:39 WIB** — CLI live test 15/15 (wallet #5), monitor verified on real txs, LangChain agent live, adversarial freeze-race / replay / double-build all failed on-chain, full LangChain demo green with transcript (`examples/full-demo/transcript-2026-11-30.md`). 75 vitest tests green. |
| Demo (`examples/autonomous-agent`) | Done — `node demo.mjs --dry-run` (offline) and `--live` (Preprod) |
| Live-test runners (`examples/cli-live-test`, `examples/adversarial-live`, `examples/full-demo`) | Done — reproducible Preprod runs with step-by-step assertions; see `docs/ENGINEERING_REPORT.md` for tx hashes |

### Security rounds and fixes

Eight red-team rounds (`security/stress/01…08-*.md`) attacked the
validators, SDK/CLI, monitor and live behaviour. Headline findings,
all fixed in the current code:

- **RT-01 Critical** — forged SpendState UTXO reset the window cap.
  Fix: setup dual-mints a one-shot **State NFT**; AgentSpend requires
  it on the state input and continuation.
- **RT06-01 High** — mixed-redeemer tx (funds `AgentSpend` + state
  `OwnerFreeze`) spent without window/cooldown accounting. Fix:
  co-execution lock on the state input's redeemer + admin transitions
  cannot bundle a funds spend. **Live-verified rejected on Preprod**
  (RT-07, 6/6 scenarios, 0 violations).
- **RT08-F1 High** — AgentSpend could rewrite the funds change datum's
  `owner_pkh` to the agent, then drain the full balance alone via
  OwnerRecover. Fix (2026-12-13): funds-datum owner continuity in both
  AgentSpend runs (spent funds must belong to the policy owner; the
  change output must name the same owner).
- **RT08-F3 / F4** — non-STATE assets could be stripped from the state
  UTXO (now full-value conservation); a crafted setup could initialise
  `window_spend` negative (now rejected). **05-F1 High** — freeze could
  confirm against a phantom state (now requires the State NFT).
- Each fix ships with adversarial aiken tests that were accepted by
  the pre-fix validator and are rejected after it.

Still open, disclosed: RT08-F2 (datum-hash input dispatch) is an
unsettled hypothesis needing compiled-context evaluation; several
Medium/Low SDK/CLI/monitor findings from RT-08 remain unfixed
(`security/stress/08-sol-live-report.md` §3–4); the RT08 fixes are
mock-verified (66/66) — live Preprod re-verification of the current
script hash is pending. Previous build (spend hash `ff2b71e1…`) was
live-verified end-to-end on Preprod 2026-11-30 (RT-07 wallet
`addr_test1wp9pd60…`, policy `805316cd…`).

Known limits (honest, not hidden): 85 tADA of valueless faucet money
stranded across test wallets (60 under the old script hash, 25 by a
datum-less funding tx); one funds UTXO per spend (spend ≤ largest
single UTXO); recovery leaves the 2 tADA state UTXO behind per retired
wallet; no frontend (CLI + SDK + LangChain tool are the interfaces).
Details in `docs/ENGINEERING_REPORT.md`.

Nothing here is marked complete until its tests pass and the run is recorded.
See `docs/` for architecture, threat model, security notes and protocol spec.

## Quick start

```bash
# Toolchain: Node >= 20, Aiken v1.1.24 on PATH
npm install

# On-chain (once contracts land)
cd contracts && aiken check && aiken build

# TypeScript
npm test            # vitest across packages
npm run build       # tsc across packages

# CLI
node packages/cli/dist/cli.js --help
node packages/cli/dist/cli.js init --sentinel-address <addr> --policy-address <addr> \
  --policy-id <56-hex> --asset-name <hex> [--provider koios|blockfrost]
node packages/cli/dist/cli.js wallet status
```

## Layout

```
contracts/            Aiken validators (sentinel spend + policy-NFT mint) + tests
packages/sdk          TypeScript SDK (MeshJS 1.9.2): datum codecs, inspection, tx building
packages/cli          Owner admin CLI
packages/monitor      Structured event log (SDK vs chain rejections kept apart)
packages/adapters     Framework-agnostic agent adapter interface
packages/agent-langchain   LangChain integration (sentinel_spend tool + adapter)
examples/autonomous-agent   End-to-end demo agent
examples/cli-live-test      15-step CLI live test (Preprod)
examples/adversarial-live   Freeze-race / replay / double-build live tests
examples/full-demo          LangChain agent story demo + transcript
tests/                Integration + adversarial test scenarios
docs/                 ARCHITECTURE.md, THREAT_MODEL.md, SECURITY.md, PROTOCOL.md
research/             Verified research notes (Aiken API, off-chain stack, frozen design)
```

## Key design decisions (verified, not assumed)

- **Plutus V3, Aiken v1.1.24, stdlib v4.0.0** — `aiken new` scaffold pin.
- **Time is POSIX ms on-chain.** No slots/epochs exist in a Plutus V3
  script context; expiry/cooldown/window are POSIX ms, slot conversion is
  off-chain (SDK `time.ts`).
- **Policy via CIP-31 reference input + one-shot Policy NFT.** The
  validator checks exactly one NFT-carrying reference input and decodes
  its inline datum; datum shape alone is never trusted.
- **Mutable spending state is a separate UTXO** (reference inputs cannot
  be updated). One validator locks both funds and state, so a spend is
  atomic with its state transition.
- **Agent auth = `extra_signatories`** (ledger-verified), not
  `verify_ed25519_signature`.
- **Freeze is not instantaneous** — it guarantees no spends *after the
  freeze tx confirms*, not after the owner clicks freeze. Documented in
  `docs/ARCHITECTURE.md` and `docs/THREAT_MODEL.md`.
- **MeshJS 1.9.2** is the off-chain primary (verified API surface from
  installed `.d.ts`; Koios Preprod keyless reads by default).
- **No Docker, no local node in v1.** Local testing via `aiken check`
  (validator logic) + vitest (SDK logic); Preprod for real txs.

## Security

Read `docs/SECURITY.md` and `docs/THREAT_MODEL.md` before touching keys.
Never commit `.env`, mnemonics or private keys. Preprod-only fresh
mnemonics for demos. No third-party audit has been performed — do not
deploy to mainnet with real funds on this repository alone.
