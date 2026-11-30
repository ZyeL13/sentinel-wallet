# Sentinel Wallet

**Autonomous AI agent spending authority on Cardano.**

An AI agent gets a restricted hot key that can execute transactions only
inside a policy the owner wrote. The owner keeps a cold key for admin,
policy updates, emergency freeze and recovery. Every spending rule is
enforced by Plutus V3 validators (Aiken) — the SDK can inspect and refuse
bad proposals, but it cannot authorise anything the validator rejects.

Built for **Cardano DevX** (DeFi dApp/protocol track). Preprod first;
mainnet only after a third-party audit.

## Status (2026-11-30, live-verified on Preprod)

| Piece | State |
|---|---|
| Aiken validators (`contracts/`) | Done — `aiken check` **42 checks, 0 errors, 0 warnings**; `aiken build` clean; spend hash `ece174b5…` |
| TS SDK core + tx builder (`packages/sdk`) | Done, `tsc` clean, **44 vitest tests green** (incl. slot-start regression test) |
| Monitor (`packages/monitor`) | Done, 4 tests green |
| Agent adapter interface (`packages/adapters`) | Done, 2 tests green (reference adapter: accept/reject contract) |
| CLI (`packages/cli`) | Done, 3 tests green — read-only + tx commands (`wallet create`, `agent spend`, `policy update`, `freeze`, `unfreeze`, `recover`); dry-run preview by default, `--yes` to submit |
| Preprod end-to-end (real txs) | **Done 2026-11-30 ~13:33 WIB** — full demo green on Preprod: setup `03bfe686…`, funding `6862db3e…`, authorised 1 tADA spend `76351c88…`, over-limit + frozen spends rejected pre-build, freeze `febdcc8c…`, unfreeze `2daa8dc3…`, recovery of 19 tADA `13b1da86…`. State after demo read back from chain: nonce 3, windowSpend 1,000,000, frozen false. See `docs/ENGINEERING_REPORT.md`. |
| Demo (`examples/autonomous-agent`) | Done — `node demo.mjs --dry-run` (offline) and `--live` (Preprod) |

Nothing here is marked complete until its tests pass and the run is recorded.
See `docs/` for architecture, threat model, security notes and protocol spec.

## Quick start

```bash
# Toolchain: Node >= 20, Aiken v1.1.24 (~/.local/bin/aiken)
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
examples/autonomous-agent   End-to-end demo agent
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
