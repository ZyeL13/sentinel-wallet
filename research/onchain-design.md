# Sentinel Wallet — frozen on-chain design (2026-11-30)

Source of truth for the Aiken build. Derived from
`research/aiken-research.md` (Aiken v1.1.24, stdlib v4.0.0 per `aiken new`
scaffold, Plutus V3). Corrections to the original brief are intentional
and documented here — do not "fix" them back.

## Toolchain (verified)

- Aiken `v1.1.24+bacbeb3` installed at `~/.local/bin/aiken` (MUSL binary,
  no cargo needed). `aiken --version` verified 2026-11-30.
- `aiken.toml`: `compiler = "v1.1.24"`, `plutus = "v3"`, stdlib `v4.0.0`
  (the version `aiken new` pins — supersedes the research note of v3.1.0).
- Tests run with `aiken check` (there is NO `aiken test` command).
- Spend handler form (Plutus V3, 4 args):
  `spend(datum: Option<Datum>, redeemer: Redeemer, own_ref: OutputReference, tx: Transaction) -> Bool`

## Time model — POSIX ms only (brief correction)

There are NO slots / epochs on-chain. `validity_range` is a POSIX-ms
`Interval`. All brief `*_slot` / `epoch_identifier` fields are
re-expressed in POSIX ms; slot↔time conversion (1 slot = 1 s) is
off-chain in the SDK. Epoch spending = a fixed-length window
(`window_ms`, e.g. 432000000 = 5 days) anchored at `window_start_ms`
in the state datum; the validator rolls the window over when the tx
validity lower bound is past `window_start_ms + window_ms`.

## Validators (contracts/validators/)

### 1. `policy_mint.ak` — one-shot Policy NFT mint policy

- Parameter: `seed: OutputReference` (the UTXO spent to mint; a UTXO
  can be spent once, so the NFT is unique).
- `mint(redeemer, policy_id, tx)`: `tx.mint` must be exactly 1 token
  named `"SENTINEL"` under `policy_id`, nothing else minted/burned,
  and `seed` must be among `tx.inputs` (spent in the same tx).
- Redeemer: `Void` / unit.

### 2. `sentinel.ak` — single spend validator for wallet funds AND state

One validator locks BOTH the wallet-funds UTXOs and the spending-state
UTXO, distinguished by datum. This makes the wallet-spend + state-update
atomic by construction (one tx, both inputs, validator runs for each)
and avoids parameterising the wallet validator with the state script hash.

- Parameters: `policy_nft_policy: PolicyId`, `policy_nft_name: ByteArray`
  (baked with `aiken blueprint apply` after the NFT is minted).
- Datum (single enum type for this validator):
  ```aiken
  pub type SentinelDatum {
    WalletFunds { owner_pkh: VerificationKeyHash }
    SpendState {
      last_spend_ms: Int,
      window_start_ms: Int,
      window_spend: Int,
      nonce: Int,
      frozen: Bool,
    }
  }
  ```
- Redeemer:
  ```aiken
  pub type SentinelRedeemer {
    AgentSpend
    OwnerFreeze
    OwnerUnfreeze
    OwnerRecover
  }
  ```
- Policy datum (inline datum on the Policy UTXO, read via CIP-31
  reference input — the Policy UTXO itself lives at the OWNER's
  payment address, spendable only by the owner, so the agent can never
  rewrite its own permissions):
  ```aiken
  pub type PolicyDatum {
    owner_pkh: VerificationKeyHash,
    agent_pkh: VerificationKeyHash,
    max_tx_lovelace: Int,
    max_window_spending: Int,
    allowed_destinations: List<VerificationKeyHash>,
    allowed_asset_policies: List<PolicyId>, // v1: empty = ADA-only
    agent_expiry_ms: Int,
    cooldown_ms: Int,
    window_ms: Int,
    policy_version: Int, // must be 1
  }
  ```
  Policy updates / agent rotation / revocation = owner spends the
  Policy UTXO (owner signature, off-chain) and recreates it with a new
  datum + the same NFT. No validator governs the Policy UTXO itself.

### Spend rules

Common helpers (in `contracts/validators/sentinel.ak` or
`contracts/lib/`): find the exactly-one reference input carrying the
policy NFT (`assets.quantity_of(value, policy, name) == 1`, filtered
list length == 1, else fail); decode its inline datum to `PolicyDatum`
(`expect InlineDatum(data)`, decode via `aiken/cbor` or datum
`from_data` — use whatever stdlib v4 offers, verify by compiling);
own-address inputs/outputs = inputs/outputs whose address equals the
address of `find_input(tx.inputs, own_ref).output`.

**AgentSpend, run on a `WalletFunds` input:**
1. Policy ref present, exactly one, NFT qty 1, datum decodes, `policy_version == 1`.
2. `agent_pkh` in `tx.extra_signatories` (ledger-verified; do NOT use
   `verify_ed25519_signature` for this).
3. `tx.validity_range` entirely before `agent_expiry_ms`.
4. State: exactly one spent input at own address with `SpendState`
   datum, `frozen == False`; exactly one output at own address with
   `SpendState` datum (the continuation — its fields are checked by
   the state-input run; this run checks existence + nonce continuity
   at least).
5. External outputs (outputs NOT at own address): every payment
   credential must be `VerificationKey(pkh)` with `pkh` in
   `allowed_destinations`; sum of lovelace to external outputs
   `<= max_tx_lovelace`; external outputs must be ADA-only
   (no non-ADA assets leave the wallet in v1).
6. `tx.mint` is zero (agent cannot mint/burn).
7. Cooldown + window cap are enforced via the state transition
   (see state run); this run also checks them directly if cheap.

**AgentSpend, run on a `SpendState` input (same tx, same redeemer):**
1. Policy ref + agent sig + expiry as above (defence in depth —
   either run failing kills the tx).
2. Exactly one `WalletFunds` input spent in the same tx.
3. Exactly one `SpendState` output at own address with:
   - `nonce == old.nonce + 1`
   - `frozen == False`
   - `last_spend_ms == <validity lower bound>` (Finite lower bound,
     else fail — agent spends must carry a validity interval with a
     finite lower bound; SDK always sets one)
   - window rollover: if lower bound `>= window_start_ms + window_ms`
     then new `window_start_ms == lower bound` (or the window start
     aligned to it — pick lower bound, document it) and
     `window_spend == spend_this_tx`; else `window_start_ms` unchanged
     and `window_spend == old.window_spend + spend_this_tx`
   - `window_spend <= max_window_spending`
   - cooldown: lower bound `>= last_spend_ms + cooldown_ms`
     (skip when `last_spend_ms == 0`)
   - `spend_this_tx` = lovelace paid to external outputs (same
     definition as the wallet run; both runs compute it identically).
4. No other `SpendState` outputs; no second state input.

**OwnerFreeze / OwnerUnfreeze, run on a `SpendState` input:**
- `owner_pkh` (from the Policy datum? NO — freeze must not depend on
  the Policy UTXO. Owner pkh comes from the `WalletFunds` datum? The
  state input run has no wallet datum. Resolution: store `owner_pkh`
  in `SpendState` too — add field `owner_pkh: VerificationKeyHash`
  to `SpendState`. Then: owner in `extra_signatories`; exactly one
  `SpendState` output, identical to input except `frozen` flipped
  (`False->True` for freeze, `True->False` for unfreeze) and
  `nonce + 1`; all other fields unchanged; no wallet input required;
  no policy ref required (emergency freeze must work even if the
  policy UTXO is unavailable). No mint.
- Add `owner_pkh` to `SpendState` in the datum definition above.

**OwnerRecover, run on a `WalletFunds` input:**
- `owner_pkh` (from the `WalletFunds` datum) in `extra_signatories`.
- Every external output pays to `VerificationKey(owner_pkh)` only.
- No state input required, no policy ref required (recovery bypasses
  a frozen state — that is the point), no mint. Change back to own
  address allowed.
- Document: recovery empties wallet funds to the owner; the stale
  state UTXO remains and is harmless (its nonce can only advance via
  a valid AgentSpend / admin transition).

**`else` handler:** fail (no mint/withdraw/publish/vote/propose).

## Concurrency / freeze semantics (document in SECURITY.md too)

- eUTXO contention: two agent spends consuming the same state UTXO —
  only one can be included; the loser fails at ledger validation
  (input already spent). No silent bypass: a spend without consuming
  + recreating the state UTXO fails both validator runs.
- Freeze is NOT instantaneous: an agent tx built on the old (active)
  state that is included BEFORE the freeze tx confirms is valid.
  After the freeze tx confirms, any tx spending the old state UTXO
  fails (input spent; the new frozen state output cannot authorise an
  AgentSpend). Document the ordering honestly.

### Datum field order (binding — SDK and validator must agree)

Aiken encodes a custom type as Constr N with fields in declaration
order. SDK encodes with Mesh `mConStrN` in the same order; `Bool`
is Constr 0 (`False`) / Constr 1 (`True`) with no fields — a raw JS
`false` inside `mConStr` fields BREAKS `serializeData` (verified
empirically 2026-11-30, Mesh 1.9.2: use `mConStr0([])` / `mConStr1([])`).

- `PolicyDatum` = Constr 0, fields in the order listed above.
- `SentinelDatum.WalletFunds` = Constr 0, `[owner_pkh]`.
- `SentinelDatum.SpendState` = Constr 1,
  `[owner_pkh, last_spend_ms, window_start_ms, window_spend, nonce, frozen]`.
- `SentinelRedeemer`: `AgentSpend` = Constr 0 `[]`,
  `OwnerFreeze` = Constr 1 `[]`, `OwnerUnfreeze` = Constr 2 `[]`,
  `OwnerRecover` = Constr 3 `[]`.
- Mesh `deserializeDatum(cbor)` returns
  `{constructor: bigint, fields: [{bytes}|{int: bigint}|{list}|{constructor, fields}]}` —
  SDK decoders must handle BigInt ints (verified by round-trip probe).

## Tests (`aiken check`, mock txs from `transaction.placeholder`)

Put tests in the validator files (or `validators/*_test.ak` if the
build prefers). Mock helpers: build `Transaction` values with record
update syntax; call `sentinel.spend(...)` / `policy_mint.mint(...)`
directly. Cover at minimum: valid agent spend; invalid agent sig;
missing policy ref; duplicated policy ref (2 NFT-carrying refs);
fake policy NFT (wrong policy id / qty 0 / qty 2); wrong policy
version; expired agent; frozen wallet; over max_tx; over window cap;
unauthorised destination; unauthorised asset leaving wallet; cooldown
violation; window rollover resets cumulative; stale state replay
(old nonce); missing state input; missing state output; state output
with wrong nonce; agent attempts OwnerFreeze (agent sig, no owner);
owner freeze / unfreeze happy path; unauthorised freeze (neither
owner nor agent); owner recovery to owner (frozen state, works);
recovery to non-owner (fails); mint policy happy path + mint without
seed spent + mint qty 2 + mint wrong name. Use `test ... fail` where
the validator is expected to error.

## Non-goals for v1 (document, do not build)

- Native-asset spending beyond ADA-only external outputs.
- Script-address destinations (allowed list is VKHs only).
- Multi-agent / multi-policy wallets (one agent per wallet).
- Plutus V4, governance actions, staking.
