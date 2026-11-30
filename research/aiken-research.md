# Aiken / Cardano Research for Sentinel Wallet

**Date:** 2026-11-30
**Purpose:** Research-only groundwork for the Sentinel Wallet build (Phase 1). No contracts were written.
**Convention:** Every factual claim is tagged **[VERIFIED]** (checked against a named official/primary source, with URL) or **[UNVERIFIED]** (could not be confirmed from an authoritative source during this pass — do not build on it without a direct check). Secondary sources (blog posts, DeepWiki summaries of repo code) are labelled as such.

---

## 1. Aiken version, download, install

### 1.1 Latest stable version

- **Latest stable: Aiken v1.1.24, released 2026-09-26.** [VERIFIED — GitHub release page, https://github.com/aiken-lang/aiken/releases/tag/v1.1.24 ; corroborated by Homebrew formulae listing stable 1.1.24, https://formulae.brew.sh/formula/aiken , and the repo CHANGELOG on main, https://raw.githubusercontent.com/aiken-lang/aiken/main/CHANGELOG.md , whose top released entry is `## v1.1.24 - 2026-09-26` with an `## unreleased` section above it, i.e. no newer release had shipped as of the 2026-11-30 check.]
- Release notes highlights for v1.1.24: first-class UPLC `Value` support (new `aiken/builtin` functions `insert_value`, `lookup_value`, `union_value`, `contains_value`, `value_data`, `un_value_data`, `scale_value`; `Value` literals in source); cheaper evaluation of scripts that inspect large `Data` values (e.g. the script context); reduced memory/time for test execution. [VERIFIED — same release page.]

### 1.2 Download (Linux x86_64)

- Release asset table for v1.1.24 lists exactly four binaries (plus checksums): [VERIFIED — release page]

  | File | Platform |
  |---|---|
  | `aiken-aarch64-apple-darwin.tar.gz` | Apple Silicon macOS |
  | `aiken-x86_64-pc-windows-msvc.tar.gz` | x64 Windows |
  | `aiken-aarch64-unknown-linux-musl.tar.gz` | ARM64 MUSL Linux |
  | `aiken-x86_64-unknown-linux-musl.tar.gz` | **x64 MUSL Linux** |

- **Linux x86_64 download URL:** `https://github.com/aiken-lang/aiken/releases/download/v1.1.24/aiken-x86_64-unknown-linux-musl.tar.gz` [VERIFIED — same asset table; URL follows the release's own download links.]
- **Gotcha: Linux builds are MUSL only — there is no glibc build.** The static MUSL binary should run on any x86_64 Linux, but do not expect a `gnu` target. [VERIFIED — asset table.]
- **No Rust/cargo needed for the prebuilt binary.** The recommended install is the official shell installer (downloads the prebuilt binary), or `aikup` (the official version manager), npm, or Homebrew. [VERIFIED — release page + https://aiken-lang.org/installation-instructions + https://developers.cardano.org/docs/developers/curriculum/smart-contracts/choose-a-language/ .]
- `cargo install aiken` exists as an alternative but **does** require a Rust toolchain; it is not the recommended path. [VERIFIED — Mesh SDK guide, https://meshjs.dev/aiken/getting-started .]

### 1.3 Install commands

```sh
# Recommended: official installer script (from the v1.1.24 release page)
curl --proto '=https' --tlsv1.2 -LsSf https://github.com/aiken-lang/aiken/releases/download/v1.1.24/aiken-installer.sh | sh

# Alternative: aikup version manager (official; then `aikup` installs latest Aiken)
curl -sSfL https://install.aiken-lang.org | bash
aikup
# or: npm install -g @aiken-lang/aikup && aikup

# Alternative: npm (prebuilt binary in the npm package)
npm install @aiken-lang/aiken@1.1.24

# Alternative: Homebrew
brew install aiken-lang/tap/aiken
```

[VERIFIED — installer command and npm/Homebrew commands are verbatim from the v1.1.24 release page; the `aikup` flow is from https://aiken-lang.org/installation-instructions and the Mesh SDK guide.]

Verify with:

```sh
aiken --version
# expected output form: `aiken v1.1.24` (exact string not captured verbatim from a primary
# source; the Mesh guide documents the shape as `aiken v1.x.x`)
```

[VERIFIED (shape) — https://meshjs.dev/aiken/getting-started ; exact `v1.1.24` string UNVERIFIED — trivial to confirm by running it after install.]

---

## 2. Aiken v1 / Plutus V3 validator skeleton — CORRECTED

### 2.1 The brief's skeleton is outdated

The brief proposes `validator { fn spend(datum, redeemer, ctx) }`. **That is NOT the current Aiken syntax.** It matches the old stdlib v1 / Plutus V2 style (`fn spend(datum, redeemer, context: ScriptContext) -> Bool`, seen in the stdlib README example). Current Aiken (v1.1.x, stdlib v2/v3, Plutus V3) uses **multi-handler validators with four arguments for `spend`**. [VERIFIED — https://developers.cardano.org/docs/developers/curriculum/smart-contracts/write-a-validator/ and https://aiken-lang.github.io/stdlib/cardano/transaction.html .]

### 2.2 Canonical spend-validator skeleton (Plutus V3)

```aiken
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/transaction.{OutputReference, Transaction}

pub type Datum {
  owner: VerificationKeyHash,
}

pub type Redeemer {
  msg: ByteArray,
}

validator hello_world {
  spend(
    datum: Option<Datum>,
    redeemer: Redeemer,
    _own_ref: OutputReference,
    self: Transaction,
  ) {
    let must_say_hello = redeemer.msg == "Hello, World!"
    expect Some(Datum { owner }) = datum
    let must_be_signed = list.has(self.extra_signatories, owner)
    must_say_hello && must_be_signed
  }

  else(_) {
    fail
  }
}
```

[VERIFIED — verbatim structure from the developer-portal "Write a Validator" page and the independent article checked against Aiken v1.1.23 (https://rya-sge.github.io/access-denied/2026/07/16/aiken-smart-contracts-cardano/).]

Key points:

- **Handler purposes under Plutus V3:** `spend`, `mint`, `withdraw`, `publish`, `vote`, `propose`, plus an `else` fallback that catches any purpose not handled explicitly. This set is fixed by the compiler. [VERIFIED — rya-sge article, citing `crates/aiken-lang/src/ast.rs`; corroborated by the developer portal.]
- **Spend handler signature (4 args):** `(datum: Option<Datum>, redeemer: Redeemer, own_ref: OutputReference, tx: Transaction)`. [VERIFIED — developer portal + stdlib `cardano/transaction` docs.]
  - `datum` is `Option<...>` because in Plutus V3 an output at a script address may carry **no datum**; the `None` case must be handled (typically `expect Some(...) = datum`, which fails the validation if absent/malformed). [VERIFIED — rya-sge article.]
  - `own_ref: OutputReference` is the reference of the UTXO being spent. Use it with `transaction.find_input(tx.inputs, own_ref)` to locate your own input. [VERIFIED — stdlib `cardano/transaction` docs.]
  - The 4th argument is the whole `Transaction`, **not** a `ScriptContext`. In stdlib v2.0.0 the old `ScriptContext` type was split out into its own module `cardano/script_context` and the handler argument became `Transaction`. [VERIFIED — stdlib CHANGELOG v2.0.0, https://112.cachefly.net/aiken-lang/stdlib/blob/main/CHANGELOG.md .]
  - Handlers return `Bool`: `True` approves, `False` / failed `expect` / `fail` rejects. [VERIFIED — developer portal.]
- **Mint handler signature:** `mint(redeemer: Redeemer, policy_id: PolicyId, tx: Transaction)`. [VERIFIED — developer portal.]
- **Parameterized validators:** parameters are written after the validator name, e.g. `validator gift_card(token_name: ByteArray, utxo_ref: OutputReference) { ... }`. Applying different parameters yields a different compiled script (different script address / policy ID). Parameters are baked in with `aiken blueprint apply -v <name> <PARAM>`. [VERIFIED — developer portal + rya-sge article.]
- **The `?` operator** after a boolean expression enables tracing — on failure it reports which condition failed. [VERIFIED — Mesh SDK course, https://meshjs.dev/resources/cardano-course/03-aiken-contracts .]
- **There is no `tx_info` in Aiken.** PlutusTx/Haskell uses `ScriptContext { scriptContextTxInfo :: TxInfo }`; Aiken's equivalent is the `Transaction` value passed directly as the handler's last argument. Do not look for `tx_info` / `script_context` fields in Aiken code. [VERIFIED — stdlib `cardano/transaction` docs show only `Transaction`; the `ScriptContext` split is documented in the stdlib v2.0.0 changelog.]
- **`find_own_input`:** no such function was found in the stdlib `cardano/transaction` docs. The documented helpers are `find_input(inputs, output_reference) -> Option<Input>` and `resolve_input(inputs, output_reference) -> Output` (fails when not found). Use `find_input(tx.inputs, own_ref)`. [UNVERIFIED as absent — searched stdlib transaction docs; absence is not proof, but `find_input` is the documented path.]

### 2.3 The `Transaction` type — exact fields (stdlib v3)

```aiken
Transaction {
  inputs: List<Input>,
  reference_inputs: List<Input>,
  outputs: List<Output>,
  fee: Lovelace,
  mint: Assets,
  certificates: List<Certificate>,
  withdrawals: Pairs<Credential, Lovelace>,
  validity_range: ValidityRange,
  extra_signatories: List<VerificationKeyHash>,
  redeemers: Pairs<ScriptPurpose, Redeemer>,
  datums: Dict<DataHash, Data>,
  id: TransactionId,
  votes: Pairs<Voter, Pairs<GovernanceActionId, Vote>>,
  proposal_procedures: List<ProposalProcedure>,
  current_treasury_amount: Option<Lovelace>,
  treasury_donation: Option<Lovelace>,
}
```

[VERIFIED — verbatim from https://aiken-lang.github.io/stdlib/cardano/transaction.html . Note: `mint` is `Assets` (not `Value`) and `fee` is `Lovelace` in the current stdlib; older docs show `mint: Value`.]

Related types (same page):

```aiken
Input { output_reference: OutputReference, output: Output }
Output {
  address: Address,
  value: Assets,
  datum: Datum,
  reference_script: Option<ScriptHash>,
}
OutputReference {
  transaction_id: Hash<Blake2b_256, Transaction>,
  output_index: Int,
}
Datum = NoDatum | DatumHash(DataHash) | InlineDatum(Data)   // constructors
Redeemer = Data                                              // type alias
ScriptPurpose = Mint(PolicyId) | Spend(OutputReference) | Withdraw(Credential)
              | Publish { at: Index, certificate: Certificate }
              | Vote(Voter) | Propose { at: Index, proposal_procedure: ProposalProcedure }
TransactionId = Hash<Blake2b_256, Transaction>
ValidityRange = Interval   // POSIX ms, see §5
```

[VERIFIED — same stdlib page.]

Useful stdlib helpers on `Transaction` (same page):

- `transaction.placeholder: Transaction` — empty transaction for building mock transactions in tests (`placeholder.validity_range == interval.everything`; `placeholder.id` is all-zero). [VERIFIED]
- `transaction.find_input(inputs, output_reference) -> Option<Input>` [VERIFIED]
- `transaction.resolve_input(inputs, output_reference) -> Output` — fails if not found. [VERIFIED]
- `transaction.find_datum(outputs, datums, datum_hash) -> Option<Data>` — looks first in the witness-set datums, then for inline datums. [VERIFIED]
- `transaction.find_script_outputs(outputs, script_hash) -> List<Output>` — all outputs paying into a script hash. [VERIFIED]

### 2.4 `cardano/address` — exact types

```aiken
Address {
  payment_credential: PaymentCredential,
  stake_credential: Option<StakeCredential>,
}
Credential = VerificationKey(VerificationKeyHash) | Script(ScriptHash)
PaymentCredential = Credential          // alias
StakeCredential = Referenced<Credential> // alias
```

Constructors/helpers: `address.from_script(script_hash) -> Address`, `address.from_verification_key(vkh) -> Address`, `address.with_delegation_key(self, vkh)`, `address.with_delegation_script(self, script_hash)`. [VERIFIED — https://aiken-lang.github.io/stdlib/cardano/address.html .]

**Destination-restriction check in Sentinel:** pattern-match `output.address.payment_credential` against `VerificationKey(allowed_pkh)` or `Script(allowed_script_hash)`. Note the stake credential is `Option<...>` — compare the payment credential only, unless delegation matters.

### 2.5 `cardano/assets` — exact types and functions

```aiken
AssetName = ByteArray                    // 0–32 bytes, free-form
PolicyId = Hash<Blake2b_224, Script>     // always 28 bytes
Tokens = Dict<AssetName, Int>
Lovelace = Int                           // alias; 1 Ada = 1,000,000 Lovelace
ada_asset_name: ByteArray = ""           // Ada has no asset name
ada_policy_id                            // empty ByteArray ("")
```

Functions (all `assets.*`): `zero`, `from_asset(policy_id, asset_name, quantity)`, `from_lovelace(quantity)`, `from_value(value)`, `has_nft(self, policy, asset_name) -> Bool`, `is_zero`, `lovelace_of(self) -> Int`, `quantity_of(self, policy_id, asset_name) -> Int`, `expect_quantity_of(...)`, `expect_lovelace_of(...)`, `tokens(self, policy_id) -> Dict<AssetName, Int>`, `policies(self) -> List<PolicyId>`, `add(...)`, `flatten` (→ `List<(PolicyId, AssetName, Int)>`), `match` / `expect_match`. [VERIFIED — https://aiken-lang.github.io/stdlib/cardano/assets.html .]

**Policy-NFT authentication pattern (the core of Sentinel's Policy UTXO check):**

```aiken
assets.quantity_of(ref_input.output.value, policy_nft_policy_id, policy_nft_name) == 1
```

Use `quantity_of` (returns 0 when absent) rather than `expect_quantity_of` (fails when absent — same effect in a validator, but `quantity_of` keeps the check a plain boolean). There is also `assets.has_nft(...)` [VERIFIED — same page], but its exact semantics (quantity == 1?) were not read in full — prefer the explicit `quantity_of(...) == 1` check.

**New in Aiken v1.1.24 / stdlib v3.1.0:** a first-class builtin `Value` type (`cardano/value` module) with `value.quantity_of`, `value.lovelace_of`, `value.contains`, `value.policies`, `value.from_assets`, `value.from_data`, `value.insert/delete/negate`. The `Value` literal syntax `{ #"policy...": { #"name": 42 }, lovelace: 42 }` is new in v1.1.24. `Transaction.mint` and `Output.value` remain `Assets` in the stdlib types; `Value` is a parallel builtin representation — do not mix them without `value.from_assets` / `assets.from_value`. [VERIFIED — https://aiken-lang.github.io/stdlib/cardano/value.html and v1.1.24 release notes.]

---

## 3. CIP-31 reference inputs

### 3.1 What CIP-31 guarantees (ledger level)

- A reference input links to an output like a normal input, except it **references** rather than spends it: the output must exist in the UTXO set; its value is **not** counted when balancing the transaction; its spending conditions are **not** checked and no witnesses/signatures are required for it; it is **not** removed from the UTXO set. Reference inputs **are** visible to scripts. [VERIFIED — https://cips.cardano.org/cip/CIP-31 .]
- Transactions must still spend at least one output. [VERIFIED — CIP-31.]
- Plutus V1 scripts cannot be spent in a transaction containing reference inputs (phase-1 failure); Plutus V2+ scripts receive them in the script context's reference-inputs field. [VERIFIED — CIP-31; Plutus V3 trivially qualifies.]
- CIP-31's own rationale for token-based identification: *"if a script is interested in referring to the data attached to a particular output, it will likely want to look at the value that is locked in the output… an oracle provider would need to distinguish the outputs that they create (with good data) from outputs created by adversaries (with bad data). They can do this with a token, so long as scripts can then see the token!"* — this is exactly the Sentinel Policy-NFT design. [VERIFIED — CIP-31, "Accessing the value locked in outputs".]
- Reference inputs alone do **not** let the output creator control who may reference it. [VERIFIED — CIP-31, "Controlling referencing".] (Irrelevant for Sentinel: the policy UTXO is meant to be publicly readable.)

### 3.2 How a validator reads a reference input (Aiken)

`tx.reference_inputs: List<Input>`, where each `Input { output_reference, output: Output }` and `Output { address, value: Assets, datum: Datum, reference_script }`. [VERIFIED — stdlib `cardano/transaction`.]

Pattern used in the official developer-portal docs (the "state-thread / beacon-token pattern", directly applicable to Sentinel's Policy UTXO):

```aiken
validator hello_world {
  spend(datum_opt: Option<Datum>, _redeemer: Data, _input: OutputReference, tx: Transaction) {
    when datum_opt is {
      Some(datum) ->
        when inputs_with_policy(tx.reference_inputs, datum.oracle_nft) is {
          [_ref_input] -> True
          _ -> False
        }
      None -> False
    }
  }
  else(_) { fail }
}
```

[VERIFIED — https://developers.cardano.org/docs/developers/curriculum/smart-contracts/write-a-validator/ .]

**⚠️ CRITICAL CORRECTION: `inputs_with_policy` is NOT in the Aiken stdlib.** It comes from **`vodka` / `cocktail`** — a third-party community utility library (`use vodka/extra/list.{inputs_with_policy}`, `use cocktail.{...}`). The same applies to `key_signed`, `valid_before`, `valid_after`, `input_inline_datum`, `output_inline_datum`, `inputs_at_with_policy`, `outputs_at_with_policy`. [VERIFIED — Mesh SDK course lessons 3–5, https://meshjs.dev/resources/cardano-course/03-aiken-contracts , which state "The examples use vodka, a utility library for common Aiken operations".]

**Implication for Sentinel:** either (a) add `vodka` as a dependency and audit it, or (b) implement the filtering in-stdlib, e.g.:

```aiken
use aiken/collection/list
use cardano/assets

// stdlib-only equivalent of inputs_with_policy(inputs, policy):
list.filter(
  tx.reference_inputs,
  fn(input) { assets.quantity_of(input.output.value, policy_id, token_name) == 1 },
)
```

The stdlib-only version is recommended for a security-critical validator (fewer trusted dependencies), at the cost of a few lines. The exact `list.filter` signature was not re-verified in this pass — it is standard Aiken (`aiken/collection/list`), confirm at build time. [VERIFIED (concept) — stdlib `cardano/assets.quantity_of` + `aiken/collection/list` exist; the one-liner above is UNVERIFIED as compilable code.]

### 3.3 Reading the reference input's datum

- **Inline datum (CIP-32, recommended):** if the Policy UTXO carries `InlineDatum(data)`, the datum is directly in `ref_input.output.datum`. Pattern-match on it and decode the `Data` into the policy type. [VERIFIED — `Datum` constructors on the stdlib transaction page; CIP-32 inline datums per CIP-31 text.]
- **Hash-only datum:** the datum preimage must be supplied in the transaction witness set (`tx.datums: Dict<DataHash, Data>`); resolve with `transaction.find_datum(outputs, datums, datum_hash)`. [VERIFIED — stdlib `find_datum` docs.]
- **Authentication checklist for the Policy UTXO (all on-chain):**
  1. Exactly one reference input carries the policy NFT: `quantity_of(value, policy_id, token_name) == 1` and the filtered list has length 1 (reject 0 and ≥2 — duplicates must fail). [VERIFIED — pattern from developer portal + CIP-31 rationale.]
  2. Optionally also pin the reference input's address: `ref_input.output.address == expected_policy_address` (the script address that holds the policy UTXO, or the owner's address, depending on design). The address is visible on the `Output` and comparable. [VERIFIED — `Output.address` field exists; the comparison pattern itself is standard.]
  3. Decode and validate the datum (policy version, status, expiry, etc.) — never trust shape alone.
  4. The NFT's minting policy itself must be one-shot (mint exactly once, bound to a unique UTXO — the `gift_card` pattern: `mint` handler requires the seeding UTXO to be spent in the minting transaction; a UTXO can be spent only once, so the token is unique). [VERIFIED — developer portal / rya-sge gift-card example.]

---

## 4. Plutus V3 specifics

### 4.1 Script context / arguments

- **Uniform script arguments (Plutus V3):** every Plutus V3 script takes the same single argument (the script context); a spending script no longer needs a datum. [VERIFIED — https://cardano.org/roadmap/ (Chang section).] In Aiken this surfaces as the 4-argument handler form in §2.2, not as a single `ScriptContext` value.
- **No `tx_info`:** see §2.1. Aiken handlers receive `Transaction` directly.

### 4.2 Signature verification

- `aiken/crypto.verify_ed25519_signature(public_key: ByteArray, message: ByteArray, signature: ByteArray) -> Bool` — public key 32 bytes, signature 64 bytes, message arbitrary length. [VERIFIED — stdlib `aiken/crypto`; corroborated by DeepWiki stdlib docs and the stdlib v2.0.0 changelog, which records the rename `verify_signature` → `verify_ed25519_signature` when ECDSA/Schnorr were added.]
- Also available: `verify_ecdsa_signature` and `verify_schnorr_signature` (both `(ByteArray, ByteArray, ByteArray) -> Bool`), plus hashes `blake2b_224`, `blake2b_256`, `keccak_256`, `sha2_256`, `sha3_256`. `VerificationKeyHash` lives in `aiken/crypto`. [VERIFIED — same sources.]
- **Design note for Sentinel:** the normal, cheap way to check "the agent signed this transaction" is **not** `verify_ed25519_signature` — it is checking `list.has(tx.extra_signatories, agent_pkh)`. The ledger already verifies every signature in `extra_signatories` before the script runs; the validator only needs to confirm the required key hash is among the signatories. `verify_ed25519_signature` is for verifying a signature over an *arbitrary message supplied in the redeemer/datum* (e.g. an off-chain attestation), which costs extra budget and needs the 32-byte pubkey + 64-byte signature on-chain. Prefer `extra_signatories` for agent/owner authorization. [VERIFIED (mechanism) — stdlib README example uses exactly `context.transaction.extra_signatories |> list.any(...)` for the signature lock; the ledger-verifies-signatures property is standard Cardano behavior, documented in the stdlib example comments.]

### 4.3 Time handling — slots do NOT exist on-chain

- **`validity_range: ValidityRange`, where `ValidityRange = Interval`, and an `Interval` is "an interval of POSIX time, measured in number of milliseconds since 1970-01-01T00:00:00Z".** [VERIFIED — verbatim from stdlib `cardano/transaction`.]
- **There is no slot number, no epoch number, and no "current time" in the Plutus V3 script context.** A validator can only reason about the transaction's validity interval bounds. [VERIFIED — the `Transaction` type has no slot/epoch field; the `aiken/interval` docs state: "From within a script, it isn't possible to know when exactly the script is executed, but we can reason about the interval bounds to validate pieces of logic." https://aiken-lang.github.io/stdlib/aiken/interval.html .]
- In Plutus V3, transaction validity ranges are always **semi-open intervals, open in the upper bound**. [VERIFIED — `aiken/interval` docs.]
- Interval helpers (`aiken/interval`): `contains(interval, point)`, `is_entirely_before`, `is_entirely_after`, `includes`, constructors `after(n)`, `entirely_after(n)`, `before(n)`, `entirely_before(n)`, `between(a, b)`, `empty`, `everything`; types `Interval { lower_bound: IntervalBound, upper_bound: IntervalBound }`, `IntervalBound { bound_type: IntervalBoundType, is_inclusive: Bool }`, `IntervalBoundType = NegativeInfinity | Finite(Int) | PositiveInfinity`. [VERIFIED — stdlib `aiken/interval` docs.]
- **⚠️ DESIGN IMPACT for Sentinel (important):** the brief's datum fields `agent_expiration_slot`, `last_spend_slot`, and `epoch_identifier` are specified in **slots/epochs, which the validator cannot see**. They must be redesigned before implementation:
  - Agent expiration → store an **expiry POSIX timestamp (ms)** and require the validity interval to be entirely before it (e.g. `interval.is_entirely_before(tx.validity_range, expiry_ms)` or equivalent bound check).
  - Cooldown → store **last-spend POSIX ms** and require `validity_range` lower bound ≥ last_spend + cooldown_ms.
  - Epoch spending cap → the validator cannot know the current epoch; the SDK must compute the epoch's POSIX window off-chain and store an `epoch_start_ms` (or window identifier) in the state datum, resetting `cumulative_spending` when the validity interval starts after the window end. The validator can only compare POSIX bounds, never "current epoch".
  - Slot↔POSIX conversion (1 slot = 1 second on Cardano since Shelley) must happen **off-chain** in the SDK/CLI. [VERIFIED (interval/POSIX facts); the redesign recommendation is engineering inference from those verified facts — flagged as such.]

### 4.4 Datum hashing

- Datums are identified by Blake2b-256 hash (`DataHash`); `tx.datums: Dict<DataHash, Data>` maps hashes to preimages; `find_datum` resolves them. Inline datums skip the hash indirection. [VERIFIED — stdlib transaction page.]
- **Recommendation:** use **inline datums** for both the Policy UTXO and the Spending State UTXO — they are readable from reference inputs and spent inputs without witness coordination, and `find_datum` falls back to inline datums anyway. Trade-off (CIP-32): inline datums raise the output's min-ADA because min-UTXO depends on output size. [VERIFIED — CIP-31 text on inline datums; min-ADA/size trade-off per CIP-32 discussion in search results.]

---

## 5. Testing — `aiken check` (there is no `aiken test` command)

### 5.1 Test format

- Tests are written **inline in `.ak` files** with the `test` keyword. A unit test is a named function taking no arguments and returning `Bool`; it passes iff it returns `True`. Tests run on the same VM as on-chain execution. [VERIFIED — https://aiken-lang.org/language-tour/tests .]
- Run with **`aiken check`** (alias `aiken c`). It type-checks and runs all tests, reporting per-test CPU/memory execution units — so tests double as cost measurements against the ledger budget. `-m <pattern>` filters by test name. [VERIFIED — aiken-lang.org tests page + rya-sge CLI table.]
- **There is no `aiken test` command.** The CLI surface (from `crates/aiken/src/cmd/mod.rs`, checked against v1.1.23) is: `new`, `build` (`b`), `check` (`c`), `fmt`, `add`, `docs`, `bench`, `blueprint`, `packages`, `tx simulate`, `uplc`. The brief's "`aiken check` / `aiken test`" should be corrected to `aiken check` only. [VERIFIED — rya-sge article CLI table.]
- Property-based tests: a `test` that takes a single `Fuzzer` argument becomes a property test; Aiken generates sampled inputs and shrinks failures to minimal counterexamples. Fuzzers come from `aiken/fuzz`. [VERIFIED — aiken-lang.org tests page.]
- Expected failures: `test foo() fail { ... }` asserts the body **errors** — this is how you assert that a validator rejects an invalid transaction (e.g. an `expect` that doesn't match). [VERIFIED — aiken-lang.org tests page + rya-sge article.]
- Automatic diffing: on failure, the runner shows both operands of a failed `==`/`>=`/`!=` assertion. [VERIFIED — aiken-lang.org tests page.]
- `aiken bench` runs benchmarks (functions measured across sampled inputs). `aiken tx simulate` evaluates a transaction's scripts and reports execution units. [VERIFIED — rya-sge CLI table.]

### 5.2 Testing a validator (mock-transaction pattern)

```aiken
test beneficiary_can_claim_after_deadline() {
  let owner = #"aabb"
  let beneficiary = #"ccdd"
  let deadline = 1_700_000_000_000 // POSIX ms
  let datum = mock_datum(deadline, owner, beneficiary)
  let tx = mock_tx([beneficiary], deadline + 1)
  let result = vesting.spend(Some(datum), Void, mock_oref(), tx)
  result == True
}
```

- Build mock transactions from `transaction.placeholder` with record update syntax (`Transaction { ..transaction.placeholder, extra_signatories: ..., validity_range: ... }`). [VERIFIED — learncardano.io recipe, https://learncardano.io/kb/recipes/aiken-unit-tests/ , and stdlib `placeholder` docs.]
- Call the handler **directly** (`vesting.spend(...)`) in tests — no node, no network, deterministic. [VERIFIED — same sources.]
- Mock-transaction builders also exist in the third-party `vodka` library (`mocktail` module: `mocktail_tx()`, `ref_tx_in(...)`, `complete()`). [VERIFIED — developer portal testing page, https://developers.cardano.org/docs/developers/curriculum/smart-contracts/testing/ .] Using `mocktail` pulls in the vodka dependency — same audit decision as §3.2.
- Test limitation (state it in the report): Aiken tests cover **on-chain validator logic only** — pure functions, type coercions, handler predicates. They do **not** cover the off-chain transaction builder or real ledger submission; those need integration tests (local devnet / Preprod). [VERIFIED — learncardano.io recipe.]

---

## 6. `aiken.toml` minimal config (Plutus V3)

**⚠️ Field-name conflict found — resolve by running `aiken new` once at build time.** Two variants circulate:

- **Variant A (recommended — used by the stdlib's own docs, the compiler source, and real projects):**

```toml
name = "zyel/sentinel-wallet"
version = "0.1.0"
compiler = "v1.1.24"
plutus = "v3"
license = "Apache-2.0"
description = "Sentinel Wallet: autonomous AI agent spending authority on Cardano"

[repository]
user = "zyel"
project = "sentinel-wallet"
platform = "github"

[[dependencies]]
name = "aiken-lang/stdlib"
version = "v3"
source = "github"
```

- **Variant B (one article):** uses `plutusVersion = "v3"` instead of `plutus = "v3"`.

Evidence for A: the stdlib DeepWiki docs state "The `compiler` field enforces the minimum Aiken version… The `plutus` field determines which Plutus language version to target (V2 or V3)"; the Aiken compiler source references `self.config.plutus`; real projects (Anvil hello-world guide, 2025-02-21; Cardano Forum inheritance project, Nov 2025) use `compiler = "v1.1.x"` + `plutus = "v3"`. Evidence for B: a single article (checked against v1.1.23) shows `plutusVersion = "v3"` in its manifest example — but `plutusVersion` is verifiably the **blueprint JSON** field (`preamble.plutusVersion`), so the article most likely conflated the two. **Use Variant A; confirm with the `aiken new` scaffold output.** [VERIFIED (Variant A, multiple independent sources) / B flagged as probably erroneous.]

- **Stdlib version to pin:** `aiken-lang/stdlib` **v3.1.0 (2026-04-25)** is the latest released version per the stdlib CHANGELOG (a `vNEXT` section exists but is unreleased). Compatibility: stdlib `>= 3.0.0` requires Aiken `>= v1.1.17` and targets Plutus V3. Pin `version = "v3"` (major alias, resolves to latest v3.x) or `"v3.1.0"` (exact). Add with `aiken add aiken-lang/stdlib --version v3`. [VERIFIED — stdlib CHANGELOG + compatibility matrix, https://deepwiki.com/aiken-lang/stdlib/2.2-version-compatibility-matrix .]
- `aiken new <owner/repo>` scaffolds: `aiken.toml`, `env/` (per-network env modules, `-e` flag), `lib/`, `validators/placeholder.ak`. [VERIFIED — rya-sge article + DeepWiki hello-world tutorial.]
- `aiken.lock` records exact resolved dependency versions. [VERIFIED — stdlib install docs.]

### 6.1 `aiken build` output — CIP-57 blueprint (`plutus.json`)

- `aiken build` produces **`plutus.json`** (CIP-57 Plutus blueprint) in the project root. Three sections: [VERIFIED — developer portal + Mesh lesson 6, https://meshjs.dev/resources/cardano-course/06-interpreting-blueprint .]
  - **`preamble`**: title, description, version, **`plutusVersion`** (e.g. `"v3"` — off-chain code must target this exact version), `compiler: { name: "Aiken", version: "v1.1.24+..." }`, license.
  - **`validators`**: one entry per validator, named `<module>.<validator>.<purpose>` (e.g. `mint.minting_policy.mint`); each has `title`, `hash`, `compiledCode` (hex CBOR of UPLC), and datum/redeemer/parameter JSON schemas under `definitions` (`$ref`).
  - **`definitions`**: reusable JSON-Schema type definitions.
- Blueprint operations: `aiken blueprint apply -v <name> <PARAM>` (bake in parameters), `aiken blueprint address -v <name>` (bech32 script address), `aiken blueprint policy -v <name>` (minting policy ID), `aiken blueprint hash -v <name>` (script hash), `aiken blueprint convert`. [VERIFIED — rya-sge CLI table + developer portal.]
- Off-chain libraries (Lucid Evolution, Mesh, CSL, Blaze, PyCardano) consume `plutus.json` rather than the Aiken source; Evolution/Mesh can codegen typed clients from it. [VERIFIED — developer portal + rya-sge article.]

---

## 7. Network compatibility & cost model (Preprod)

- **Plutus V3 is live on Preprod.** It arrived with the Chang hard fork (protocol version 9, Conway era, mainnet 1 Sep 2024, epoch 507); testnets received it before mainnet. [VERIFIED — https://cardano.org/roadmap/ .]
- **Current mainnet protocol version is 11** (van Rossem hard fork, 18 Jul 2026, epoch 644, Conway era, no new ledger era). Plutus V4 is **planned** for the Dijkstra hard fork (protocol version 12, code completion targeted Q4 2026, mainnet Q2 2027 per the roadmap page) and is **not live**. [VERIFIED — cardano.org roadmap page.]
  - Van Rossem added new Plutus V3 built-ins (BLS multi-scalar multiplication, native arrays, modular exponentiation, better `Value` handling) — relevant because Aiken v1.1.24's first-class `Value` support targets exactly these. [VERIFIED — secondary source cardanoada.asia roadmap summary; the "better Value handling" claim is UNVERIFIED against a primary source.]
  - **Preprod's exact current protocol version was not directly verified** in this pass (expected to track mainnet at v11; confirm via Koios/Blockfrost `GET /network` or `cardano-cli query protocol-parameters` at build time). [UNVERIFIED]
- **Execution-unit limits (mainnet, current):** per transaction **14,000,000 mem / 10,000,000,000 steps**; per block **62,000,000 mem** (block steps: sources disagree — 20,000,000,000 per LidoNation Dec 2025 vs 40,000,000,000 in an older Koios genesis dump; treat block-steps as UNVERIFIED). Script execution prices: `prSteps` 721/10,000,000, `prMem` 577/10,000 (lovelace per unit). Collateral: **150%**, max **3** collateral inputs. Min fee: a=44, b=155381 lovelace. Min-UTXO: 4,310 lovelace per UTXO byte (`coins_per_utxo_size`). [VERIFIED (tx limits, prices, collateral, min fee) — LidoNation parameter pages, https://www.lidonation.com/en/posts/max-tx-ex-mem/ , corroborated by Koios genesis dumps; block-steps flagged as conflicting; **Preprod values UNVERIFIED** — same parameters are expected but must be read from Preprod itself at build time.]
- **Practical consequence:** a Sentinel spend transaction runs **three scripts** in the worst case (wallet spend + state spend + possibly a mint-policy check on the reference NFT — no, reference inputs don't run their scripts; only the two spend validators + any mint in the same tx). Budget the two spend validators against the 14M mem / 10B steps per-tx cap and measure with `aiken check` (reports mem/cpu per test) and `aiken tx simulate`. The v1.1.24 optimizer note ("scripts that inspect large Data values get several times faster") directly helps Sentinel, whose validators inspect the full transaction context. [VERIFIED (caps + v1.1.24 note); the "two validators" count is design inference.]

---

## 8. Gotchas & corrections register (for the build)

| # | Gotcha | Status |
|---|---|---|
| 1 | Brief's `validator { fn spend(datum, redeemer, ctx) }` is pre-v2 syntax. Current form is the 4-arg handler `(datum: Option<Datum>, redeemer, own_ref: OutputReference, tx: Transaction)`. | [VERIFIED] §2.1–2.2 |
| 2 | There is no `aiken test` command. Tests run via `aiken check`. | [VERIFIED] §5.1 |
| 3 | `inputs_with_policy`, `key_signed`, `valid_before/after`, `input/output_inline_datum` are **vodka/cocktail (third-party)**, not stdlib. Decide: depend on vodka (audit it) or write stdlib-only filters. | [VERIFIED] §3.2 |
| 4 | `aiken.toml` uses `plutus = "v3"` (not `plutusVersion`); `plutusVersion` is the blueprint-JSON field. Confirm via `aiken new` scaffold. | [VERIFIED] §6 |
| 5 | Linux binaries are **MUSL-only**; no glibc build. | [VERIFIED] §1.2 |
| 6 | **No slots/epochs on-chain.** `agent_expiration_slot`, `last_spend_slot`, `epoch_identifier` must be re-expressed in POSIX ms against `validity_range`. Slot↔time conversion is off-chain (SDK). | [VERIFIED] §4.3 |
| 7 | Agent signature check should use `tx.extra_signatories` (ledger-verified), not `verify_ed25519_signature`, unless verifying an arbitrary redeemer-supplied message. | [VERIFIED] §4.2 |
| 8 | Reference inputs don't run the referenced UTXO's validator and need no signatures — so a *fake* policy UTXO costs an attacker nothing to reference; the NFT + datum checks in §3.3 are the entire authentication. Never check datum shape alone. | [VERIFIED] §3.1 + §3.3 |
| 9 | State UTXO must be a **separate spent input/output pair** (reference inputs can't be mutated) — the brief already requires this; confirmed feasible: spend validator sees `tx.inputs`/`tx.outputs` and can enforce exactly-one state input and exactly-one continuing state output at the same script address with incremented nonce. | [VERIFIED (mechanism) — `Transaction.inputs/outputs` fields; the exact continuity check is design inference] |
| 10 | Inline datums recommended for policy + state UTXOs (readable from reference inputs without witness coordination); costs extra min-ADA. | [VERIFIED] §4.4 |
| 11 | `Transaction.mint` is `Assets` in current stdlib (older docs show `Value`); v1.1.24 adds a separate builtin `Value` type — don't mix them. | [VERIFIED] §2.3/§2.5 |
| 12 | Plutus V4 / Dijkstra not live; do not target V4 features. Preprod protocol version to confirm at build time. | [VERIFIED] §7 |
| 13 | `find_own_input` not found in stdlib docs; use `find_input(tx.inputs, own_ref)`. | [UNVERIFIED-as-absent] §2.2 |
| 14 | `aiken --version` exact output string (`aiken v1.1.24`) not captured verbatim; shape `aiken v1.x.x` documented. Confirm by running. | [UNVERIFIED — trivial] §1.3 |
| 15 | `expect` in a handler fails the whole validation (fail-closed); `?` adds trace info on failure. Use `expect` for authentication checks, `?`-traced booleans for business rules. | [VERIFIED] §2.2/§5 |

---

## 9. Recommended frozen choices for the build (derived from the above)

- **Aiken v1.1.24** (installer script), **stdlib v3** (≥3.0.0, prefer v3.1.0), **`plutus = "v3"`**, Plutus V3, Preprod.
- **Two spend validators** (wallet + spending-state) + **one one-shot mint policy** for the policy NFT, all parameterized where useful (`validator name(param: ...)` + `aiken blueprint apply`).
- **Policy authentication:** reference input + `quantity_of(...) == 1` on the policy NFT + exactly-one match + inline-datum decode + version/status checks. No vodka dependency unless the team accepts the audit cost.
- **Time:** POSIX ms everywhere on-chain; slots only off-chain.
- **Tests:** `test ... { ... }` + `test ... fail { ... }` in `.ak` files, run with `aiken check`; mock txs from `transaction.placeholder`; adversarial cases per the brief's §4 list map 1:1 onto handler-level tests.

---

## 10. Sources

1. Aiken v1.1.24 release — https://github.com/aiken-lang/aiken/releases/tag/v1.1.24
2. Aiken CHANGELOG (main) — https://raw.githubusercontent.com/aiken-lang/aiken/main/CHANGELOG.md
3. Aiken installation instructions — https://aiken-lang.org/installation-instructions
4. Aiken tests — https://aiken-lang.org/language-tour/tests
5. Homebrew formula (aiken 1.1.24) — https://formulae.brew.sh/formula/aiken
6. Cardano Developer Portal: Write a Validator — https://developers.cardano.org/docs/developers/curriculum/smart-contracts/write-a-validator/
7. Cardano Developer Portal: Testing Validators — https://developers.cardano.org/docs/developers/curriculum/smart-contracts/testing/
8. Cardano Developer Portal: Choose a Smart Contract Language — https://developers.cardano.org/docs/developers/curriculum/smart-contracts/choose-a-language/
9. Aiken stdlib: `cardano/transaction` — https://aiken-lang.github.io/stdlib/cardano/transaction.html
10. Aiken stdlib: `cardano/address` — https://aiken-lang.github.io/stdlib/cardano/address.html
11. Aiken stdlib: `cardano/assets` — https://aiken-lang.github.io/stdlib/cardano/assets.html
12. Aiken stdlib: `cardano/value` — https://aiken-lang.github.io/stdlib/cardano/value.html
13. Aiken stdlib: `aiken/interval` — https://aiken-lang.github.io/stdlib/aiken/interval.html
14. Aiken stdlib CHANGELOG (v2.0.0 migration, v3.1.0) — https://112.cachefly.net/aiken-lang/stdlib/blob/main/CHANGELOG.md
15. Aiken stdlib version compatibility matrix — https://deepwiki.com/aiken-lang/stdlib/2.2-version-compatibility-matrix (secondary)
16. CIP-31 Reference Inputs — https://cips.cardano.org/cip/CIP-31
17. Cardano roadmap / hard forks (Chang PV9, Plomin PV10, van Rossem PV11, Dijkstra PV12 planned) — https://cardano.org/roadmap/
18. Mesh SDK Cardano course, Lessons 3–6 — https://meshjs.dev/resources/cardano-course/03-aiken-contracts (and /04-contract-testing, /06-interpreting-blueprint)
19. Mesh SDK Aiken getting started — https://meshjs.dev/aiken/getting-started
20. "Writing Cardano Smart Contracts with Aiken" (checked against v1.1.23) — https://rya-sge.github.io/access-denied/2026/07/16/aiken-smart-contracts-cardano/ (secondary; its `plutusVersion`-in-`aiken.toml` example is treated as erroneous — see §6)
21. LearnCardano: Aiken unit tests — https://learncardano.io/kb/recipes/aiken-unit-tests/ (secondary)
22. LidoNation protocol parameters (max_tx_ex_mem etc.) — https://www.lidonation.com/en/posts/max-tx-ex-mem/ (secondary)
