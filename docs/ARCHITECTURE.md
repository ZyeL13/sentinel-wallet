# Sentinel Wallet — Architecture

## What it is

Sentinel separates **operational authority** (an AI agent's hot key) from
**financial ownership** (a human owner's cold key) on Cardano. The agent
may move funds only inside a policy the owner wrote; every rule is enforced
by Plutus V3 validators, not by the SDK. The SDK is an optimiser and a
user-experience layer — a compromised or buggy SDK cannot authorise a spend
the validator would reject.

## Components

```
contracts/validators/sentinel.ak    — spend validator (wallet funds + state)
contracts/validators/policy_mint.ak — one-shot mint policy for the Policy NFT
packages/sdk                          — TS SDK (MeshJS 1.9.2): read, inspect, build, submit
packages/cli                          — owner admin CLI (init/status/policy/freeze/recover)
packages/monitor                      — structured event log (SDK vs chain rejections kept apart)
packages/adapters                     — framework-agnostic agent adapter interface
examples/autonomous-agent             — end-to-end demo agent
```

## On-chain design

### UTXOs

| UTXO | Locked at | Datum | Mutable? |
|---|---|---|---|
| Policy UTXO | Owner payment address | `PolicyDatum` (inline) + 1 Policy NFT | Yes — owner spends + recreates it |
| Wallet funds UTXO(s) | Sentinel validator | `WalletFunds { owner_pkh }` | Spent by agent (within policy) or owner (recovery) |
| Spending-state UTXO | Sentinel validator | `SpendState { owner_pkh, last_spend_ms, window_start_ms, window_spend, nonce, frozen }` | Consumed + recreated on every agent spend and every admin transition |

### Policy NFT authentication (CIP-31)

The wallet validator reads the Policy UTXO through a **reference input**
(`tx.reference_inputs`). Authentication is the NFT, not the datum shape:

1. Exactly one reference input carries the Policy NFT
   (`quantity_of(value, policy_id, "SENTINEL") == 1`; 0 or ≥2 fails).
2. Its inline datum decodes to `PolicyDatum` with `policy_version == 1`.
3. The NFT mint policy is one-shot: minting requires spending a seed UTXO
   that can only be spent once, so the token is unique and unforgable.

A fake policy UTXO costs an attacker nothing to reference — the NFT +
datum checks are the entire authentication. Never trust datum shape alone.

### Time is POSIX ms

Plutus V3 exposes no slots or epochs — only `validity_range`, a POSIX-ms
interval. Agent expiry, cooldown and the spending window are all POSIX ms
on-chain; slot↔time conversion (1 slot = 1 s) happens off-chain in the SDK
(`packages/sdk/src/time.ts`). The spending "epoch" is a fixed-length window
(`window_ms`, e.g. 5 days) anchored at `window_start_ms` in the state datum;
the validator rolls it over when the spend instant passes the window end.

**Slot-start rule (found live on Preprod 2026-11-30).** The ledger
converts the tx's `invalidBefore` slot back to POSIX ms as the START of
that slot, and the validator requires the new state's `last_spend_ms`
to EQUAL that lower bound exactly. A raw `Date.now()` is up to 999 ms
after the slot start, so the SDK uses the start of the enclosing slot
as the spend instant (`slotStartMsOf` in `txbuild.ts`), never the raw
millisecond timestamp. The upper bound needs no such treatment: the
ledger's upper bound is at or before the requested ms, so the SDK's
expiry check stays conservative.

### Fee-payer change is not a payment

A real agent spend always has a change output paying the agent's own
key (its fee input minus the fee). The validator therefore defines
"spend" as external outputs EXCLUDING those paying the agent's own
VKH (`spend_outputs` in `sentinel.ak`). Excluding it is safe only
because of the wallet-conservation check in both `AgentSpend` runs:
exactly one `WalletFunds` output must hold exactly
`funds_input − spend`, and the state output's lovelace must equal the
state input's. Any wallet funds diverted to the agent disguised as
change shrink the wallet change output and fail conservation. The
first live Preprod spend was rejected for exactly this reason (the
original validator counted the agent's change as a payment) — see
`docs/ENGINEERING_REPORT.md`.

### Single validator for funds + state

One spend validator locks both the wallet funds and the state UTXO,
distinguished by datum. An agent spend must consume both and recreate the
state with `nonce + 1`, updated `last_spend_ms`, rolled-over window and
`frozen == False`. Either validator run failing kills the transaction, and
the two runs check overlapping rules (defence in depth). This also makes
the spend atomic: there is no transaction that moves funds without
advancing state.

### Redeemers

| Redeemer | Who | Effect |
|---|---|---|
| `AgentSpend` | Agent key in `extra_signatories` | Pay allowed destinations within limits, advance state |
| `OwnerFreeze` / `OwnerUnfreeze` | Owner key | Flip `frozen`, `nonce + 1`, nothing else changes; no policy ref needed |
| `OwnerRecover` | Owner key | Pay wallet funds to the owner only; bypasses frozen state; no state input needed |

Policy updates, agent rotation and revocation are **off-validator**: the
owner spends the Policy UTXO at their own address and recreates it with a
new datum + the same NFT. The agent can never rewrite its own permissions.

## Off-chain design

- **SDK** (`@sentinel-wallet/sdk`): pure modules first — datum codecs
  (`datum.ts`, Mesh round-trip verified), time helpers (`time.ts`) and the
  inspection pipeline (`validate.ts`, a pure mirror of the validator rules
  with named rejection reasons). Chain I/O (provider reads, tx building
  with Mesh `MeshTxBuilder`, submission) sits on top and is labelled as
  such. SDK rejection ≠ chain rejection; the monitor keeps them apart.
- **Providers**: Koios Preprod (keyless reads) by default; Blockfrost
  Preprod (free key) as the drop-in upgrade. No Docker, no local node in v1.
- **CLI**: owner commands only; prints a transaction preview before any
  sensitive submission; never prints keys or mnemonics.
- **Monitor**: local JSONL event log + snapshot (spends, rejections by
  stage, window spend, nonce, frozen, policy version, agent expiry).
  It does not claim to see on-chain rejections it never observed.

## Concurrency and freeze semantics (honest limits)

- **eUTXO contention**: two agent spends consuming the same state UTXO —
  only one can be included; the loser fails ledger validation (input already
  spent). A spend that does not consume + recreate state fails both
  validator runs. There is no way to bypass the state update.
- **Freeze is not instantaneous**: an agent tx built on the old active state
  that is included *before* the freeze tx confirms is valid. After the
  freeze tx confirms, any tx spending the old state UTXO fails (input spent;
  the new frozen state cannot authorise `AgentSpend`). The freeze guarantees
  "no *further* spends after confirmation", not "no spends after the owner
  clicks freeze".

## What v1 does not do

- ADA-only external payments (native-asset allow-list exists in the datum
  but external outputs must be ADA-only until asset handling is audited).
- VKH destinations only (no script-address recipients).
- One agent per wallet; no multi-agent or multi-policy wallets.
- No Plutus V4, no staking, no governance actions.
