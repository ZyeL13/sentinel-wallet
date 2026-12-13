use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite, between, is_entirely_before}
use cardano/address.{Address, Script, VerificationKey, from_verification_key}
use cardano/assets.{
  Assets, PolicyId, add, from_asset, from_lovelace, is_zero, lovelace_of,
  quantity_of, without_lovelace,
}
use cardano/transaction.{
  Datum, InlineDatum, Input, NoDatum, Output, OutputReference, Spend,
  Transaction, placeholder, resolve_input,
}

/// Sentinel Wallet — spend validator for wallet funds AND spending state.
///
/// One validator locks BOTH the wallet-funds UTXOs and the spending-state
/// UTXO, distinguished by datum. This makes a wallet spend and its state
/// update atomic by construction (one transaction, both inputs, this
/// validator runs once per input) and avoids parameterising the wallet
/// validator with the state script hash.
///
/// Parameters (baked with `aiken blueprint apply` after the Policy NFT is
/// minted):
///   - `policy_nft_policy` / `policy_nft_name`: identity of the Policy NFT.
///     A reference input carrying exactly one such token authenticates the
///     Policy UTXO; its inline datum is the spending policy. The Policy
///     UTXO itself lives at the owner's payment address, so the agent can
///     never rewrite its own permissions.
///
/// Time is POSIX milliseconds everywhere on-chain (there are no slots or
/// epochs in the Plutus V3 script context). The SDK converts slots to
/// POSIX ms off-chain (1 slot = 1 s).
///
/// Concurrency / freeze semantics (see also docs/SECURITY.md):
///   - eUTXO contention: two agent spends consuming the same state UTXO —
///     only one can be included; the loser fails at ledger validation
///     (input already spent). A spend that does not consume AND recreate
///     the state UTXO fails both validator runs below.
///   - Freeze is NOT instantaneous: an agent tx built on the old (active)
///     state that is included BEFORE the freeze tx confirms is valid.
///     After the freeze tx confirms, any tx spending the old state UTXO
///     fails (input spent; the new frozen state output cannot authorise
///     an AgentSpend).
/// Datum of every UTXO locked by this validator.
pub type SentinelDatum {
  /// Wallet funds. Only the owner key hash matters; the agent may spend
  /// these funds only under the authenticated policy + state transition.
  WalletFunds { owner_pkh: VerificationKeyHash }
  /// Mutable spending state. Consumed and recreated on every agent
  /// spend and on every admin transition. `owner_pkh` is stored here
  /// (as well as in `WalletFunds`) so freeze/unfreeze do NOT depend on
  /// the Policy UTXO being available.
  SpendState {
    owner_pkh: VerificationKeyHash,
    last_spend_ms: Int,
    window_start_ms: Int,
    window_spend: Int,
    nonce: Int,
    frozen: Bool,
  }
}

pub type SentinelRedeemer {
  AgentSpend
  OwnerFreeze
  OwnerUnfreeze
  OwnerRecover
}

/// Policy datum (inline datum on the Policy UTXO, read via CIP-31
/// reference input). `policy_version` must be 1. `allowed_asset_policies`
/// is v1-reserved: empty means ADA-only (external outputs must be
/// ADA-only — see `outputs_ada_only`).
pub type PolicyDatum {
  owner_pkh: VerificationKeyHash,
  agent_pkh: VerificationKeyHash,
  max_tx_lovelace: Int,
  max_window_spending: Int,
  allowed_destinations: List<VerificationKeyHash>,
  allowed_asset_policies: List<PolicyId>,
  agent_expiry_ms: Int,
  cooldown_ms: Int,
  window_ms: Int,
  policy_version: Int,
}

validator sentinel(policy_nft_policy: PolicyId, policy_nft_name: ByteArray) {
  spend(
    datum: Option<SentinelDatum>,
    redeemer: SentinelRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    // Fails if `own_ref` is not among the transaction inputs.
    let own_addr = resolve_input(tx.inputs, own_ref).address
    when redeemer is {
      AgentSpend ->
        when datum is {
          Some(WalletFunds { .. }) ->
            agent_spend_wallet(tx, own_addr, policy_nft_policy, policy_nft_name)
          Some(SpendState { .. }) ->
            agent_spend_state(tx, own_addr, policy_nft_policy, policy_nft_name)
          None -> fail
        }
      OwnerFreeze ->
        admin_transition(tx, own_addr, datum, True, policy_nft_policy)
      OwnerUnfreeze ->
        admin_transition(tx, own_addr, datum, False, policy_nft_policy)
      OwnerRecover ->
        when datum is {
          Some(WalletFunds { owner_pkh }) ->
            owner_recover(tx, own_addr, owner_pkh)
          _ -> fail
        }
    }
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Policy authentication (CIP-31 reference input)
// ---------------------------------------------------------------------------

/// Find and authenticate the Policy UTXO: exactly one reference input
/// must carry exactly one Policy NFT, its datum must be inline and decode
/// to a `PolicyDatum` with `policy_version == 1`. Anything else fails the
/// transaction (fail-closed via `expect`).
fn policy_from_refs(
  tx: Transaction,
  nft_policy: PolicyId,
  nft_name: ByteArray,
) -> PolicyDatum {
  let refs = tx.reference_inputs
    |> list.filter(
        fn(input) { quantity_of(input.output.value, nft_policy, nft_name) == 1 },
      )
  expect [ref_input] = refs
  expect InlineDatum(data) = ref_input.output.datum
  expect policy: PolicyDatum = data
  expect policy.policy_version == 1
  policy
}

// ---------------------------------------------------------------------------
// Datum decoding helpers
// ---------------------------------------------------------------------------

/// Soft-decode an output datum into a `SentinelDatum`. Returns `None`
/// for missing / hashed / malformed / foreign datums (never fails).
fn as_sentinel_datum(d: Datum) -> Option<SentinelDatum> {
  when d is {
    InlineDatum(data) ->
      if data is WalletFunds { owner_pkh }: SentinelDatum {
        Some(WalletFunds { owner_pkh })
      } else if data is SpendState {
        owner_pkh,
        last_spend_ms,
        window_start_ms,
        window_spend,
        nonce,
        frozen,
      }: SentinelDatum {
        Some(
          SpendState {
            owner_pkh,
            last_spend_ms,
            window_start_ms,
            window_spend,
            nonce,
            frozen,
          },
        )
      } else {
        None
      }
    _ -> None
  }
}

/// WalletFunds inputs paying to `own_addr` (full inputs, for value checks).
fn funds_inputs_full(tx: Transaction, own_addr: Address) -> List<Input> {
  tx.inputs
    |> list.filter(
        fn(i) {
          i.output.address == own_addr && when
            as_sentinel_datum(i.output.datum)
          is {
            Some(WalletFunds { .. }) -> True
            _ -> False
          }
        },
      )
}

/// WalletFunds outputs paying to `own_addr` (the wallet change output).
fn funds_outputs(tx: Transaction, own_addr: Address) -> List<Output> {
  tx.outputs
    |> list.filter(
        fn(o) {
          o.address == own_addr && when as_sentinel_datum(o.datum) is {
            Some(WalletFunds { .. }) -> True
            _ -> False
          }
        },
      )
}

/// SpendState inputs paying to `own_addr` (full inputs, for value checks).
fn state_inputs_full(tx: Transaction, own_addr: Address) -> List<Input> {
  tx.inputs
    |> list.filter(
        fn(i) {
          i.output.address == own_addr && when
            as_sentinel_datum(i.output.datum)
          is {
            Some(SpendState { .. }) -> True
            _ -> False
          }
        },
      )
}

/// SpendState outputs paying to `own_addr` (full outputs, for value checks).
fn state_outputs_full(tx: Transaction, own_addr: Address) -> List<Output> {
  tx.outputs
    |> list.filter(
        fn(o) {
          o.address == own_addr && when as_sentinel_datum(o.datum) is {
            Some(SpendState { .. }) -> True
            _ -> False
          }
        },
      )
}

// ---------------------------------------------------------------------------
// Output inspection helpers
// ---------------------------------------------------------------------------

/// Outputs NOT paying back into this wallet.
fn external_outputs(tx: Transaction, own_addr: Address) -> List<Output> {
  tx.outputs |> list.filter(fn(o) { o.address != own_addr })
}

/// Outputs that count as wallet spend: everything not paying back into
/// the wallet, EXCEPT outputs paying the agent's own verification key.
/// The fee-paying agent always receives change from its own UTXOs, and
/// that change is the agent's money returning — not wallet funds. It is
/// safe to exclude it ONLY because the wallet-change conservation check
/// (see `agent_spend_wallet` / `agent_spend_state`) pins every other
/// lovelace of wallet value: any wallet funds diverted to the agent
/// would shrink the wallet change output and fail conservation.
/// (Found live on Preprod 2026-11-30: the first authorised spend was
/// rejected because the agent's fee change was counted as a payment.)
fn spend_outputs(
  tx: Transaction,
  own_addr: Address,
  agent: VerificationKeyHash,
) -> List<Output> {
  tx.outputs
    |> list.filter(
        fn(o) {
          o.address != own_addr && when o.address.payment_credential is {
            VerificationKey(pkh) -> pkh != agent
            Script(_) -> True
          }
        },
      )
}

/// Lovelace paid to external outputs. This is the definition of
/// "spend this tx", computed identically by both AgentSpend runs.
fn external_spend(outputs: List<Output>) -> Int {
  outputs |> list.foldl(0, fn(o, acc) { acc + lovelace_of(o.value) })
}

/// Every external output must pay to a `VerificationKey` credential in
/// the allow-list. Script destinations are never allowed in v1.
fn destinations_allowed(
  outputs: List<Output>,
  allowed: List<VerificationKeyHash>,
) -> Bool {
  list.all(
    outputs,
    fn(o) {
      when o.address.payment_credential is {
        VerificationKey(pkh) -> list.has(allowed, pkh)
        Script(_) -> False
      }
    },
  )
}

/// v1: no non-ADA assets may leave the wallet.
fn outputs_ada_only(outputs: List<Output>) -> Bool {
  list.all(outputs, fn(o) { is_zero(without_lovelace(o.value)) })
}

/// Finite lower bound of the validity range, in POSIX ms. Agent spends
/// must carry a validity interval with a finite lower bound (the SDK
/// always sets one); an unbounded lower bound fails.
fn validity_lower_ms(tx: Transaction) -> Int {
  expect Finite(lb) = tx.validity_range.lower_bound.bound_type
  lb
}

// ---------------------------------------------------------------------------
// State NFT authentication (RT-01) + redeemer co-execution (RT06-01)
// ---------------------------------------------------------------------------

/// Asset name of the State NFT ("STATE" as UTF-8 bytes). Must match
/// `state_token_name` in policy_mint.ak: the setup transaction mints
/// exactly one such token under the same one-shot policy as the Policy
/// NFT, so exactly one SpendState UTXO in the world can carry it.
const state_nft_name: ByteArray = #"5354415445"

/// True when the value carries exactly one State NFT under `nft_policy`.
fn has_state_nft(assets: Assets, nft_policy: PolicyId) -> Bool {
  quantity_of(assets, nft_policy, state_nft_name) == 1
}

/// The redeemer attached to a script input, read from `tx.redeemers`.
/// Fails (fail-closed) when the input carries no redeemer entry: a
/// spend whose state input has no recorded redeemer cannot prove
/// co-execution, so it must not pass.
fn state_input_redeemer(
  tx: Transaction,
  state_ref: OutputReference,
) -> SentinelRedeemer {
  expect Some(Pair(_, raw_redeemer)) = list.find(
    tx.redeemers,
    fn(pair) {
      when pair.1st is {
        Spend(ref) -> ref == state_ref
        _ -> False
      }
    },
  )
  expect redeemer: SentinelRedeemer = raw_redeemer
  redeemer
}

// ---------------------------------------------------------------------------
// AgentSpend — run on a WalletFunds input
// ---------------------------------------------------------------------------

fn agent_spend_wallet(
  tx: Transaction,
  own_addr: Address,
  nft_policy: PolicyId,
  nft_name: ByteArray,
) -> Bool {
  let policy = policy_from_refs(tx, nft_policy, nft_name)
  let agent_ok = list.has(tx.extra_signatories, policy.agent_pkh)
  let expiry_ok = is_entirely_before(tx.validity_range, policy.agent_expiry_ms)

  // RT-01 FIX: exactly one SpendState input, and it must be genuine —
  // carrying exactly one State NFT (one-shot minted at setup, so no
  // second such UTXO can exist). A planted state without the token
  // fails here.
  let state_ins = state_inputs_full(tx, own_addr)
  expect [state_in] = state_ins
  expect has_state_nft(state_in.output.value, nft_policy)

  // RT06-01 FIX: co-execution lock. The state input in THIS tx must
  // carry the AgentSpend redeemer — a mixed-redeemer tx that freezes
  // the state (OwnerFreeze) while spending the funds is rejected here,
  // so its payment can no longer bypass window/cooldown accounting.
  expect AgentSpend = state_input_redeemer(tx, state_in.output_reference)

  expect  
      Some(SpendState {
        owner_pkh: state_owner,
        frozen: old_frozen,
        nonce: old_nonce,
        ..
      })
    = as_sentinel_datum(state_in.output.datum)
  // RT-04 FIX: the state's owner must match the policy's owner.
  let state_owner_ok = state_owner == policy.owner_pkh
  let state_active = !old_frozen

  // RT-01 FIX: the state continuation output must forward the State NFT.
  let state_outs = state_outputs_full(tx, own_addr)
  expect [state_out] = state_outs
  expect has_state_nft(state_out.value, nft_policy)
  expect Some(SpendState { nonce: new_nonce, .. }) = as_sentinel_datum(
    state_out.datum,
  )
  let nonce_ok = new_nonce == old_nonce + 1

  // External outputs: destinations, ADA-only, per-tx cap. The agent's own
  // fee change is NOT a payment (see `spend_outputs`).
  let ext = spend_outputs(tx, own_addr, policy.agent_pkh)
  let spend = external_spend(ext)
  let dest_ok = destinations_allowed(ext, policy.allowed_destinations)
  let ada_only = outputs_ada_only(ext)
  // RT-07 FIX: a zero-lovelace spend is rejected, so nonce/cooldown
  // cannot be advanced for free.
  let amount_ok = spend > 0 && spend <= policy.max_tx_lovelace
  // The agent can neither mint nor burn.
  let mint_ok = is_zero(tx.mint)
  // Wallet conservation: exactly one WalletFunds output, holding exactly
  // the input funds minus this tx's spend. Without this, excluding the
  // agent's change from `spend` would let the agent divert wallet funds
  // to itself disguised as change. Non-ADA assets are conserved too.
  let fund_ins = funds_inputs_full(tx, own_addr)
  expect [fund_in] = fund_ins
  let fund_outs = funds_outputs(tx, own_addr)
  expect [fund_out] = fund_outs
  let conservation_ok = lovelace_of(fund_out.value) == lovelace_of(
    fund_in.output.value,
  ) - spend
  let assets_ok = without_lovelace(fund_out.value) == without_lovelace(
    fund_in.output.value,
  )
  // RT08-F1 FIX: funds-datum owner continuity. The spent funds must
  // belong to the policy owner, and the change output must name the
  // SAME owner. Without this the agent could rewrite the continuation
  // datum's owner_pkh to itself and then drain the full balance alone
  // via OwnerRecover (which takes authority from the datum).
  expect Some(WalletFunds { owner_pkh: fund_in_owner }) = as_sentinel_datum(
    fund_in.output.datum,
  )
  expect Some(WalletFunds { owner_pkh: fund_out_owner }) = as_sentinel_datum(
    fund_out.datum,
  )
  let funds_owner_ok = fund_in_owner == policy.owner_pkh && fund_out_owner == fund_in_owner
  // RT08-F3 FIX: the state UTXO's FULL value (lovelace + State NFT +
  // any other native assets riding on it) is conserved — a lovelace-
  // only check let the agent strip non-STATE assets to itself.
  let state_value_ok = state_out.value == state_in.output.value

  agent_ok && expiry_ok && state_owner_ok && state_active && nonce_ok && dest_ok && ada_only && amount_ok && mint_ok && conservation_ok && assets_ok && funds_owner_ok && state_value_ok
}

// ---------------------------------------------------------------------------
// AgentSpend — run on a SpendState input (same tx, same redeemer)
// ---------------------------------------------------------------------------

fn agent_spend_state(
  tx: Transaction,
  own_addr: Address,
  nft_policy: PolicyId,
  nft_name: ByteArray,
) -> Bool {
  let policy = policy_from_refs(tx, nft_policy, nft_name)
  let agent_ok = list.has(tx.extra_signatories, policy.agent_pkh)
  let expiry_ok = is_entirely_before(tx.validity_range, policy.agent_expiry_ms)
  let lb = validity_lower_ms(tx)

  // Exactly one wallet-funds input must be spent in the same tx.
  let fund_ins = funds_inputs_full(tx, own_addr)
  expect [fund_in] = fund_ins

  // RT-01 FIX: the state input and output must carry the State NFT.
  let state_ins = state_inputs_full(tx, own_addr)
  expect [state_in] = state_ins
  expect has_state_nft(state_in.output.value, nft_policy)
  expect  
      Some(SpendState {
        owner_pkh: old_owner,
        last_spend_ms: old_last,
        window_start_ms: old_start,
        window_spend: old_spend,
        nonce: old_nonce,
        frozen: old_frozen,
      })
    = as_sentinel_datum(state_in.output.datum)

  let state_outs_full = state_outputs_full(tx, own_addr)
  expect [state_out] = state_outs_full
  expect has_state_nft(state_out.value, nft_policy)
  expect  
      Some(SpendState {
        owner_pkh: new_owner,
        last_spend_ms: new_last,
        window_start_ms: new_start,
        window_spend: new_spend,
        nonce: new_nonce,
        frozen: new_frozen,
      })
    = as_sentinel_datum(state_out.datum)

  // Spend this tx, computed identically to the wallet run: payments only,
  // excluding the agent's own fee change (see `spend_outputs`).
  let ext = spend_outputs(tx, own_addr, policy.agent_pkh)
  let spend = external_spend(ext)
  // RT-07 FIX: a zero-lovelace spend is rejected here too.
  let spend_positive = spend > 0

  // Window rollover: when the validity lower bound has passed the end of
  // the current window, the window restarts AT the lower bound and the
  // cumulative spend resets to this tx's spend.
  let rolled = lb >= old_start + policy.window_ms
  let expected_start = if rolled {
    lb
  } else {
    old_start
  }
  let expected_spend = if rolled {
    spend
  } else {
    old_spend + spend
  }
  // Cooldown: skipped when the state has never been spent (`last == 0`).
  let cooldown_ok = old_last == 0 || lb >= old_last + policy.cooldown_ms

  // RT-04 FIX: the old state's owner must be the policy's owner.
  // RT08-F4 FIX: the incoming window counter must be non-negative —
  // a crafted setup could otherwise initialise it negative and
  // inflate the effective window cap (the mint handler never
  // inspects output datums, so the check belongs here).
  let transition_ok = old_owner == policy.owner_pkh && old_spend >= 0 && !old_frozen && !new_frozen && new_owner == old_owner && new_nonce == old_nonce + 1 && new_last == lb && new_start == expected_start && new_spend == expected_spend && new_spend <= policy.max_window_spending && cooldown_ok

  // Wallet conservation (same as the wallet run) and state-UTXO value
  // conservation. Non-ADA assets on the wallet change output are
  // conserved too (see the wallet run — same griefing vector).
  let fund_outs = funds_outputs(tx, own_addr)
  expect [fund_out] = fund_outs
  let conservation_ok = lovelace_of(fund_out.value) == lovelace_of(
    fund_in.output.value,
  ) - spend
  let assets_ok = without_lovelace(fund_out.value) == without_lovelace(
    fund_in.output.value,
  )
  // RT08-F1 FIX: funds-datum owner continuity (same as the wallet
  // run) — the agent cannot rewrite the continuation's owner_pkh and
  // then recover the full balance alone.
  expect Some(WalletFunds { owner_pkh: fund_in_owner }) = as_sentinel_datum(
    fund_in.output.datum,
  )
  expect Some(WalletFunds { owner_pkh: fund_out_owner }) = as_sentinel_datum(
    fund_out.datum,
  )
  let funds_owner_ok = fund_in_owner == policy.owner_pkh && fund_out_owner == fund_in_owner
  // RT08-F3 FIX: FULL state-value conservation (was lovelace-only) —
  // non-STATE native assets riding on the state UTXO can no longer
  // be stripped to the agent.
  let state_value_ok = state_out.value == state_in.output.value

  agent_ok && expiry_ok && spend_positive && transition_ok && conservation_ok && assets_ok && funds_owner_ok && state_value_ok
}

// ---------------------------------------------------------------------------
// OwnerFreeze / OwnerUnfreeze — run on a SpendState input
// ---------------------------------------------------------------------------

fn admin_transition(
  tx: Transaction,
  own_addr: Address,
  datum: Option<SentinelDatum>,
  freeze: Bool,
  nft_policy: PolicyId,
) -> Bool {
  // Deliberately does NOT depend on the Policy UTXO: an emergency freeze
  // must work even if the policy reference is unavailable. Owner
  // authority comes from the state datum itself.
  expect  
      Some(SpendState {
        owner_pkh,
        last_spend_ms,
        window_start_ms,
        window_spend,
        nonce,
        frozen,
      })
    = datum

  // RT06-01 FIX: an admin freeze/unfreeze may not be bundled with a
  // wallet-funds spend — the two can no longer ride in one tx.
  let no_funds_spent = list.is_empty(funds_inputs_full(tx, own_addr))

  let owner_ok = list.has(tx.extra_signatories, owner_pkh)
  // Freeze flips False -> True; unfreeze flips True -> False. A
  // same-state "transition" is rejected.
  let direction_ok = frozen != freeze

  let state_ins = state_inputs_full(tx, own_addr)
  expect [state_in] = state_ins
  let outs_full = state_outputs_full(tx, own_addr)
  expect [state_out] = outs_full

  // 05-F1 FIX: the state being frozen/unfrozen must be the GENUINE
  // one (carrying the one-shot State NFT). Without this, a freeze
  // could confirm against a planted phantom SpendState while the
  // real wallet stays active. Full-value conservation below then
  // forces the NFT into the continuation output as well.
  expect has_state_nft(state_in.output.value, nft_policy)

  // RT-03 FIX: the state UTXO's FULL value (lovelace + all assets,
  // including the State NFT) is conserved — a freeze can no longer
  // shrink or drain it.
  let state_value_ok = state_out.value == state_in.output.value

  expect  
      Some(SpendState {
        owner_pkh: new_owner,
        last_spend_ms: new_last,
        window_start_ms: new_start,
        window_spend: new_spend,
        nonce: new_nonce,
        frozen: new_frozen,
      })
    = as_sentinel_datum(state_out.datum)

  let fields_ok = new_owner == owner_pkh && new_last == last_spend_ms && new_start == window_start_ms && new_spend == window_spend && new_nonce == nonce + 1 && new_frozen == freeze

  no_funds_spent && owner_ok && direction_ok && state_value_ok && fields_ok && is_zero(
    tx.mint,
  )
}

// ---------------------------------------------------------------------------
// OwnerRecover — run on a WalletFunds input
// ---------------------------------------------------------------------------

fn owner_recover(
  tx: Transaction,
  own_addr: Address,
  owner_pkh: VerificationKeyHash,
) -> Bool {
  // Recovery bypasses a frozen state — that is the point — and needs no
  // policy reference. Every external output must pay the owner; change
  // back to the wallet address is allowed. The stale state UTXO remains
  // and is harmless (its nonce can only advance via a valid AgentSpend
  // or admin transition).
  let owner_ok = list.has(tx.extra_signatories, owner_pkh)
  let ext = external_outputs(tx, own_addr)
  let all_to_owner = list.all(
    ext,
    fn(o) {
      when o.address.payment_credential is {
        VerificationKey(pkh) -> pkh == owner_pkh
        Script(_) -> False
      }
    },
  )
  owner_ok && all_to_owner && is_zero(tx.mint)
}

// ---------------------------------------------------------------------------
// Tests
//
// Mock transactions are built from `transaction.placeholder` and the
// handlers are called directly (`sentinel.spend(...)`), so these tests
// cover on-chain validator logic only — not the off-chain builder or
// real ledger submission.
// ---------------------------------------------------------------------------

const test_owner: VerificationKeyHash = #"aa"

const test_agent: VerificationKeyHash = #"bb"

const test_dest_a: VerificationKeyHash = #"01"

const test_dest_b: VerificationKeyHash = #"02"

const test_stranger: VerificationKeyHash = #"03"

const test_nft_policy: PolicyId = #"cc"

const test_nft_name: ByteArray = #"53454e54494e454c"

const test_script_hash: ScriptHash = #"dd"

fn test_script_addr() -> Address {
  Address {
    payment_credential: Script(test_script_hash),
    stake_credential: None,
  }
}

fn test_oref(index: Int) -> OutputReference {
  OutputReference { transaction_id: #"00", output_index: index }
}

fn test_input(
  ref: OutputReference,
  addr: Address,
  value: Assets,
  datum: Datum,
) -> Input {
  Input {
    output_reference: ref,
    output: Output { address: addr, value, datum, reference_script: None },
  }
}

fn test_output(addr: Address, value: Assets, datum: Datum) -> Output {
  Output { address: addr, value, datum, reference_script: None }
}

fn test_policy() -> PolicyDatum {
  PolicyDatum {
    owner_pkh: test_owner,
    agent_pkh: test_agent,
    max_tx_lovelace: 10_000_000,
    max_window_spending: 50_000_000,
    allowed_destinations: [test_dest_a, test_dest_b],
    allowed_asset_policies: [],
    agent_expiry_ms: 1_700_000_000_000,
    cooldown_ms: 3_600_000,
    window_ms: 432_000_000,
    policy_version: 1,
  }
}

fn test_state(last: Int, spent: Int, nonce: Int, frozen: Bool) -> SentinelDatum {
  test_state_full(last, 1_000_000, spent, nonce, frozen)
}

fn test_state_full(
  last: Int,
  start: Int,
  spent: Int,
  nonce: Int,
  frozen: Bool,
) -> SentinelDatum {
  SpendState {
    owner_pkh: test_owner,
    last_spend_ms: last,
    window_start_ms: start,
    window_spend: spent,
    nonce,
    frozen,
  }
}

fn test_funds_in() -> Input {
  test_input(
    test_oref(0),
    test_script_addr(),
    from_lovelace(100_000_000),
    InlineDatum(WalletFunds { owner_pkh: test_owner }),
  )
}

/// Wallet funds input that also carries 5 units of a non-ADA token
/// (policy #"ee", name "TOK"). Used by the asset-conservation tests:
/// the token must survive the spend in the wallet change output.
fn test_funds_in_with_token() -> Input {
  let value = from_lovelace(100_000_000)
    |> add(#"ee", #"544f4b", 5)
  test_input(
    test_oref(0),
    test_script_addr(),
    value,
    InlineDatum(WalletFunds { owner_pkh: test_owner }),
  )
}

fn test_state_in(last: Int, spent: Int, nonce: Int, frozen: Bool) -> Input {
  // The genuine state UTXO carries exactly one State NFT (one-shot
  // minted at setup). Tests that model a FORGED state build their input
  // by hand without the token instead of using this helper.
  let value = from_lovelace(2_000_000)
    |> add(test_nft_policy, state_nft_name, 1)
  test_input(
    test_oref(1),
    test_script_addr(),
    value,
    InlineDatum(test_state(last, spent, nonce, frozen)),
  )
}

fn test_policy_ref(policy: PolicyDatum) -> Input {
  let value = from_lovelace(2_000_000)
    |> add(test_nft_policy, test_nft_name, 1)
  test_input(
    test_oref(9),
    from_verification_key(test_owner),
    value,
    InlineDatum(policy),
  )
}

fn test_pay_out(amount: Int, dest: VerificationKeyHash) -> Output {
  test_output(from_verification_key(dest), from_lovelace(amount), NoDatum)
}

fn test_state_out(last: Int, spent: Int, nonce: Int, frozen: Bool) -> Output {
  // The state continuation output forwards the State NFT.
  let value = from_lovelace(2_000_000)
    |> add(test_nft_policy, state_nft_name, 1)
  test_output(
    test_script_addr(),
    value,
    InlineDatum(test_state(last, spent, nonce, frozen)),
  )
}

fn test_state_out_full(
  last: Int,
  start: Int,
  spent: Int,
  nonce: Int,
  frozen: Bool,
) -> Output {
  // The state continuation output forwards the State NFT.
  let value = from_lovelace(2_000_000)
    |> add(test_nft_policy, state_nft_name, 1)
  test_output(
    test_script_addr(),
    value,
    InlineDatum(test_state_full(last, start, spent, nonce, frozen)),
  )
}

/// Wallet change: funds input 100,000,000 minus the 5,000,000 spend.
/// Carries the WalletFunds datum, exactly as the SDK builder emits it.
fn test_change_out() -> Output {
  test_wallet_change_out(95_000_000)
}

fn test_wallet_change_out(amount: Int) -> Output {
  test_output(
    test_script_addr(),
    from_lovelace(amount),
    InlineDatum(WalletFunds { owner_pkh: test_owner }),
  )
}

/// Wallet change output that also carries `qty` units of the "TOK"
/// token (policy #"ee"). The conservation check requires the change
/// output to carry exactly the input's non-ADA assets.
fn test_wallet_change_out_with_token(amount: Int, qty: Int) -> Output {
  let value = from_lovelace(amount)
    |> add(#"ee", #"544f4b", qty)
  test_output(
    test_script_addr(),
    value,
    InlineDatum(WalletFunds { owner_pkh: test_owner }),
  )
}

/// The fee-paying agent's change: its own money returning, never wallet
/// funds. The validator excludes it from the spend (see `spend_outputs`).
fn test_agent_change_out() -> Output {
  test_output(
    from_verification_key(test_agent),
    from_lovelace(9_000_000),
    NoDatum,
  )
}

/// Canonical valid agent spend: agent pays 5,000,000 lovelace to dest_a.
/// Validity lower bound 2,000,000; window (start 1,000,000, 432,000,000 ms)
/// does not roll; cooldown skipped (state never spent); nonce 5 -> 6.
fn test_base_tx() -> Transaction {
  // The redeemer Data for an AgentSpend run (constr 0, no fields).
  // Annotated as Data so the Pairs list unifies: a bare AgentSpend
  // literal would infer List<Pair<ScriptPurpose, SentinelRedeemer>>.
  let agent_redeemer: Data = AgentSpend
  Transaction {
    ..placeholder,
    inputs: [test_funds_in(), test_state_in(0, 0, 5, False)],
    reference_inputs: [test_policy_ref(test_policy())],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
    validity_range: between(2_000_000, 3_000_000),
    extra_signatories: [test_agent],
    // Both script inputs carry the AgentSpend redeemer, exactly as the
    // ledger records them. The wallet run reads the STATE input's
    // redeemer from here (co-execution lock, RT06-01).
    redeemers: [
      Pair(Spend(test_oref(0)), agent_redeemer),
      Pair(Spend(test_oref(1)), agent_redeemer),
    ],
  }
}

/// Run BOTH AgentSpend runs (wallet input + state input) on a tx.
/// A real spend needs both to approve.
fn both_agent_runs(tx: Transaction) -> Bool {
  let wallet = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_owner }),
    AgentSpend,
    test_oref(0),
    tx,
  )
  let state = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, False)),
    AgentSpend,
    test_oref(1),
    tx,
  )
  wallet && state
}

/// Same as `both_agent_runs`, but the spent state input datum is the
/// given one (for tests that mutate the old state).
fn both_agent_runs_with_state(tx: Transaction, old: SentinelDatum) -> Bool {
  let wallet = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_owner }),
    AgentSpend,
    test_oref(0),
    tx,
  )
  let state = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(old),
    AgentSpend,
    test_oref(1),
    tx,
  )
  wallet && state
}

test agent_spend_valid() {
  both_agent_runs(test_base_tx())
}

test agent_spend_invalid_agent_sig() fail {
  let tx = Transaction { ..test_base_tx(), extra_signatories: [test_stranger] }
  both_agent_runs(tx)
}

test agent_spend_missing_policy_ref() fail {
  let tx = Transaction { ..test_base_tx(), reference_inputs: [] }
  both_agent_runs(tx)
}

test agent_spend_duplicated_policy_ref() fail {
  let ref = test_policy_ref(test_policy())
  let tx = Transaction { ..test_base_tx(), reference_inputs: [ref, ref] }
  both_agent_runs(tx)
}

test agent_spend_fake_policy_nft_wrong_policy() fail {
  // Reference input carries a "SENTINEL" token minted under a DIFFERENT
  // policy id — it must not authenticate the policy datum.
  let value = from_lovelace(2_000_000)
    |> add(#"ff", test_nft_name, 1)
  let fake_ref = test_input(
    test_oref(9),
    from_verification_key(test_owner),
    value,
    InlineDatum(test_policy()),
  )
  let tx = Transaction { ..test_base_tx(), reference_inputs: [fake_ref] }
  both_agent_runs(tx)
}

test agent_spend_fake_policy_nft_qty_two() fail {
  // Reference input carries TWO policy NFTs — quantity must be exactly 1.
  let value = from_lovelace(2_000_000)
    |> add(test_nft_policy, test_nft_name, 2)
  let fake_ref = test_input(
    test_oref(9),
    from_verification_key(test_owner),
    value,
    InlineDatum(test_policy()),
  )
  let tx = Transaction { ..test_base_tx(), reference_inputs: [fake_ref] }
  both_agent_runs(tx)
}

test agent_spend_wrong_policy_version() fail {
  let policy = PolicyDatum { ..test_policy(), policy_version: 2 }
  let tx = Transaction {
    ..test_base_tx(),
    reference_inputs: [test_policy_ref(policy)],
  }
  both_agent_runs(tx)
}

test agent_spend_malformed_policy_datum() fail {
  // Policy datum decodes to the wrong type (a wallet datum, not a policy).
  let bad_ref = test_input(
    test_oref(9),
    from_verification_key(test_owner),
    from_lovelace(2_000_000)
      |> add(test_nft_policy, test_nft_name, 1),
    InlineDatum(WalletFunds { owner_pkh: test_owner }),
  )
  let tx = Transaction { ..test_base_tx(), reference_inputs: [bad_ref] }
  both_agent_runs(tx)
}

test agent_spend_policy_ref_no_datum() fail {
  let bad_ref = test_input(
    test_oref(9),
    from_verification_key(test_owner),
    from_lovelace(2_000_000)
      |> add(test_nft_policy, test_nft_name, 1),
    NoDatum,
  )
  let tx = Transaction { ..test_base_tx(), reference_inputs: [bad_ref] }
  both_agent_runs(tx)
}

test agent_spend_expired_agent() fail {
  // Validity range starts after the agent expiry (1,700,000,000,000 ms).
  let tx = Transaction {
    ..test_base_tx(),
    validity_range: between(1_700_000_000_001, 1_700_000_000_002),
  }
  both_agent_runs(tx)
}

test agent_spend_frozen_wallet() fail {
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(0, 0, 5, True)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, True),
      test_change_out(),
    ],
  }
  both_agent_runs_with_state(tx, test_state(0, 0, 5, True))
}

test agent_spend_over_max_tx() fail {
  // 11,000,000 > max_tx_lovelace 10,000,000 (window cap still fine).
  // Wallet change is exactly 100,000,000 - 11,000,000 so the tx fails
  // ONLY on the per-tx cap, not on conservation.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(11_000_000, test_dest_a),
      test_state_out(2_000_000, 11_000_000, 6, False),
      test_wallet_change_out(89_000_000),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_over_window_cap() fail {
  // 46,000,000 already spent + 5,000,000 = 51,000,000 > 50,000,000 cap.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(0, 46_000_000, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 51_000_000, 6, False),
      test_change_out(),
    ],
  }
  both_agent_runs_with_state(tx, test_state(0, 46_000_000, 5, False))
}

test agent_spend_unauthorised_destination() fail {
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_stranger),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_unauthorised_asset_leaving() fail {
  // External output carries a non-ADA token: v1 is ADA-only.
  let pay_value = from_lovelace(5_000_000)
    |> add(#"ee", #"544f4b", 1)
  let pay = test_output(from_verification_key(test_dest_a), pay_value, NoDatum)
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      pay,
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_cooldown_violation() fail {
  // Last spend at 1,500,000 ms; cooldown 3,600,000 ms; this tx's lower
  // bound 2,000,000 ms is only 500,000 ms later.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(1_500_000, 0, 5, False)],
  }
  both_agent_runs_with_state(tx, test_state(1_500_000, 0, 5, False))
}

test agent_spend_window_rollover_resets() {
  // Lower bound 500,000,000 >= window end (1,000,000 + 432,000,000):
  // window restarts AT the lower bound, cumulative resets to this tx.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(0, 46_000_000, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(500_000_000, 500_000_000, 5_000_000, 6, False),
      test_change_out(),
    ],
    validity_range: between(500_000_000, 501_000_000),
  }
  // NOTE: the new state's window_start is 500,000,000 (== lower bound),
  // not the old 1,000,000 — the rollover restarts the window there.
  let wallet = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_owner }),
    AgentSpend,
    test_oref(0),
    tx,
  )
  let state = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 46_000_000, 5, False)),
    AgentSpend,
    test_oref(1),
    tx,
  )
  wallet && state
}

test agent_spend_stale_state_replay() fail {
  // New state replays the OLD nonce (5) instead of advancing to 6.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 5, False),
      test_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_missing_state_input() fail {
  let tx = Transaction { ..test_base_tx(), inputs: [test_funds_in()] }
  both_agent_runs(tx)
}

test agent_spend_missing_state_output() fail {
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [test_pay_out(5_000_000, test_dest_a), test_change_out()],
  }
  both_agent_runs(tx)
}

test agent_spend_state_output_wrong_nonce() fail {
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 99, False),
      test_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_mint_forbidden() fail {
  // Agent tries to mint alongside the spend.
  let tx = Transaction {
    ..test_base_tx(),
    mint: from_asset(#"ee", #"544f4b", 1),
  }
  both_agent_runs(tx)
}

test agent_spend_large_agent_change_ok() {
  // The agent's own change can be large (its own money): it is excluded
  // from the spend, so the 5,000,000 payment still passes all caps.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out(),
      test_output(
        from_verification_key(test_agent),
        from_lovelace(40_000_000),
        NoDatum,
      ),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_agent_change_inflated_fails() fail {
  // Agent diverts 40,000,000 of wallet funds to itself as "change":
  // the wallet change output shrinks to 55,000,000, failing conservation
  // (100,000,000 - 5,000,000 = 95,000,000).
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_wallet_change_out(55_000_000),
      test_output(
        from_verification_key(test_agent),
        from_lovelace(49_000_000),
        NoDatum,
      ),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_missing_wallet_change_fails() fail {
  // No WalletFunds output at all: conservation cannot hold.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_wallet_change_wrong_amount_fails() fail {
  // Wallet change 90,000,000 != 100,000,000 - 5,000,000.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_wallet_change_out(90_000_000),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_state_output_wrong_lovelace_fails() fail {
  // State output holds 3,000,000 instead of the input's 2,000,000.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_output(
        test_script_addr(),
        from_lovelace(3_000_000),
        InlineDatum(test_state(2_000_000, 5_000_000, 6, False)),
      ),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

// --- Adversarial: asset conservation ---

test agent_spend_wallet_tokens_dropped_fails() fail {
  // Funds input carries 5 TOK; the change output drops them entirely.
  // Lovelace conservation still holds (95,000,000) — the token loss
  // must be caught by the non-ADA asset check, not the lovelace check.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in_with_token(), test_state_in(0, 0, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_wallet_tokens_preserved_ok() {
  // Same input, but the change output carries all 5 TOK: passes.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in_with_token(), test_state_in(0, 0, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_wallet_change_out_with_token(95_000_000, 5),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_wallet_tokens_partly_dropped_fails() fail {
  // Change output carries only 4 of the 5 TOK: partial loss also fails.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in_with_token(), test_state_in(0, 0, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_wallet_change_out_with_token(95_000_000, 4),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

// --- Adversarial: state-transition tampering + replay ---

test agent_spend_new_last_wrong_fails() fail {
  // New state's last_spend_ms must equal the validity lower bound
  // (2,000,000); replaying an old timestamp fails.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(1_000_000, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_window_spend_understated_fails() fail {
  // Old window spend 46,000,000 + 5,000,000 spend must give 51,000,000;
  // claiming 5,000,000 (a reset without rollover) fails — this is how
  // an agent would try to dodge the window cap.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(0, 46_000_000, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs_with_state(tx, test_state(0, 46_000_000, 5, False))
}

test agent_spend_window_start_tampered_fails() fail {
  // No rollover (lower bound 2,000,000 < window end 433,000,000), so the
  // window start must stay 1,000,000 — moving it fails.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(2_000_000, 2_000_000, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_agent_freezes_via_spend_fails() fail {
  // The agent cannot flip the state to frozen inside a spend (that
  // would be a self-imposed freeze the owner could not see coming —
  // and, symmetrically, an unfrozen spend must never leave a frozen
  // state behind).
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, True),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_split_payments_over_cap_fails() fail {
  // Two payments of 6,000,000 each — each under max_tx 10,000,000,
  // but the SUM (12,000,000) exceeds it. The cap applies to the whole
  // transaction, not per output.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(6_000_000, test_dest_a),
      test_pay_out(6_000_000, test_dest_b),
      test_state_out(2_000_000, 12_000_000, 6, False),
      test_wallet_change_out(88_000_000),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_two_state_inputs_fails() fail {
  // The tx consumes the state UTXO twice (same input listed twice).
  // Exactly one state input is required; the duplicate fails both runs.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [
      test_funds_in(),
      test_state_in(0, 0, 5, False),
      test_state_in(0, 0, 5, False),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_two_funds_inputs_fails() fail {
  // Two distinct wallet-funds inputs in one spend: conservation is
  // defined for exactly one funds input, so this fails.
  let funds2 = test_input(
    test_oref(2),
    test_script_addr(),
    from_lovelace(50_000_000),
    InlineDatum(WalletFunds { owner_pkh: test_owner }),
  )
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), funds2, test_state_in(0, 0, 5, False)],
  }
  both_agent_runs(tx)
}

test agent_spend_state_owner_changed_fails() fail {
  // The output state's owner_pkh differs from the input's: the agent
  // cannot hand the wallet's state (and future freeze authority) to
  // another key.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_output(
        test_script_addr(),
        from_lovelace(2_000_000),
        InlineDatum(
          SpendState {
            owner_pkh: test_stranger,
            last_spend_ms: 2_000_000,
            window_start_ms: 1_000_000,
            window_spend: 5_000_000,
            nonce: 6,
            frozen: False,
          },
        ),
      ),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

// --- OwnerFreeze / OwnerUnfreeze ---

fn test_freeze_tx(
  frozen_in: Bool,
  frozen_out: Bool,
  signer: VerificationKeyHash,
  nonce_out: Int,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [test_state_in(0, 0, 5, frozen_in)],
    outputs: [test_state_out(0, 0, nonce_out, frozen_out)],
    validity_range: between(2_000_000, 3_000_000),
    extra_signatories: [signer],
  }
}

test owner_freeze_happy() {
  let tx = test_freeze_tx(False, True, test_owner, 6)
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, False)),
    OwnerFreeze,
    test_oref(1),
    tx,
  )
}

test owner_unfreeze_happy() {
  let tx = test_freeze_tx(True, False, test_owner, 6)
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, True)),
    OwnerUnfreeze,
    test_oref(1),
    tx,
  )
}

test agent_attempts_owner_freeze() fail {
  // The agent's key is not the owner's: freeze must reject it.
  let tx = test_freeze_tx(False, True, test_agent, 6)
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, False)),
    OwnerFreeze,
    test_oref(1),
    tx,
  )
}

test unauthorised_freeze() fail {
  let tx = test_freeze_tx(False, True, test_stranger, 6)
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, False)),
    OwnerFreeze,
    test_oref(1),
    tx,
  )
}

test owner_freeze_wrong_direction() fail {
  // Freezing an already-frozen state (no flip) is rejected.
  let tx = test_freeze_tx(True, True, test_owner, 6)
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, True)),
    OwnerFreeze,
    test_oref(1),
    tx,
  )
}

test owner_freeze_stale_nonce() fail {
  // Freeze output must advance the nonce by exactly 1.
  let tx = test_freeze_tx(False, True, test_owner, 5)
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, False)),
    OwnerFreeze,
    test_oref(1),
    tx,
  )
}

test owner_freeze_tampers_window_spend_fails() fail {
  // A freeze must preserve the spending counters exactly; rewriting
  // window_spend (e.g. resetting it to 0) is rejected.
  let tx = Transaction {
    ..placeholder,
    inputs: [test_state_in(0, 46_000_000, 5, False)],
    outputs: [
      test_output(
        test_script_addr(),
        from_lovelace(2_000_000),
        InlineDatum(test_state(0, 0, 6, True)),
      ),
    ],
    validity_range: between(2_000_000, 3_000_000),
    extra_signatories: [test_owner],
  }
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 46_000_000, 5, False)),
    OwnerFreeze,
    test_oref(1),
    tx,
  )
}

test owner_unfreeze_by_agent_fails() fail {
  // The agent cannot unfreeze the wallet itself.
  let tx = test_freeze_tx(True, False, test_agent, 6)
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, True)),
    OwnerUnfreeze,
    test_oref(1),
    tx,
  )
}

test owner_freeze_mint_fails() fail {
  // A freeze that also mints is rejected (mint must be empty).
  let tx = Transaction {
    ..test_freeze_tx(False, True, test_owner, 6),
    mint: from_asset(#"ee", #"544f4b", 1),
  }
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, False)),
    OwnerFreeze,
    test_oref(1),
    tx,
  )
}

// --- OwnerRecover ---

fn test_recover_tx(
  pay_to: VerificationKeyHash,
  signer: VerificationKeyHash,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [test_funds_in()],
    outputs: [test_pay_out(50_000_000, pay_to), test_change_out()],
    validity_range: between(2_000_000, 3_000_000),
    extra_signatories: [signer],
  }
}

test owner_recovery_to_owner() {
  // Recovery works with no state input and no policy reference at all
  // (it bypasses a frozen state by design).
  let tx = test_recover_tx(test_owner, test_owner)
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_owner }),
    OwnerRecover,
    test_oref(0),
    tx,
  )
}

test owner_recovery_to_non_owner() fail {
  let tx = test_recover_tx(test_stranger, test_owner)
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_owner }),
    OwnerRecover,
    test_oref(0),
    tx,
  )
}

test owner_recovery_by_agent() fail {
  let tx = test_recover_tx(test_owner, test_agent)
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_owner }),
    OwnerRecover,
    test_oref(0),
    tx,
  )
}

test owner_recovery_mint_fails() fail {
  // Recovery that also mints is rejected (mint must be empty).
  let tx = Transaction {
    ..test_recover_tx(test_owner, test_owner),
    mint: from_asset(#"ee", #"544f4b", 1),
  }
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_owner }),
    OwnerRecover,
    test_oref(0),
    tx,
  )
}

// --- RT-08 adversarial: funds-datum owner continuity (F1), state-asset
// conservation (F3), negative window accounting (F4), phantom freeze
// (05-F1). Each fail-test below was ACCEPTED by the pre-fix validator
// (mock-confirmed in security/stress/08-sol-live-report.md); the fix
// makes both AgentSpend runs reject them. ---

/// Wallet change output naming an arbitrary owner in its datum.
fn test_change_out_owner(amount: Int, owner: VerificationKeyHash) -> Output {
  test_output(
    test_script_addr(),
    from_lovelace(amount),
    InlineDatum(WalletFunds { owner_pkh: owner }),
  )
}

test agent_spend_funds_owner_rewrite_to_agent_fails() fail {
  // RT08-F1 step 1: an otherwise-canonical 5,000,000 spend whose
  // WalletFunds change output names the AGENT as owner. If this were
  // accepted, the agent could then OwnerRecover the full 95,000,000
  // continuation alone (owner_recover takes authority from the datum).
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out_owner(95_000_000, test_agent),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_funds_owner_rewrite_to_stranger_fails() fail {
  // Same rewrite, naming a third party: owner continuity must hold
  // regardless of who the new owner would be.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out_owner(95_000_000, test_stranger),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_foreign_funds_input_fails() fail {
  // A WalletFunds UTXO whose datum names the agent (planted deposit)
  // must not be spendable under the owner's policy at all: its owner
  // does not match the policy owner.
  let foreign_funds = test_input(
    test_oref(0),
    test_script_addr(),
    from_lovelace(100_000_000),
    InlineDatum(WalletFunds { owner_pkh: test_agent }),
  )
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [foreign_funds, test_state_in(0, 0, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out_owner(95_000_000, test_agent),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_state_assets_stripped_fails() fail {
  // RT08-F3: the genuine state UTXO also carries 100 TOK. The spend
  // forwards the STATE NFT + lovelace but diverts all 100 TOK to the
  // agent's own output. Full state-value conservation must reject it.
  let state_in_value = from_lovelace(2_000_000)
    |> add(test_nft_policy, state_nft_name, 1)
    |> add(#"ee", #"544f4b", 100)
  let state_in = test_input(
    test_oref(1),
    test_script_addr(),
    state_in_value,
    InlineDatum(test_state(0, 0, 5, False)),
  )
  let agent_out_value = from_lovelace(9_000_000)
    |> add(#"ee", #"544f4b", 100)
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), state_in],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out(),
      test_output(from_verification_key(test_agent), agent_out_value, NoDatum),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_state_assets_preserved_ok() {
  // Positive control for F3: the state UTXO carries 100 TOK and the
  // continuation forwards them untouched (as the SDK builder does).
  let state_in_value = from_lovelace(2_000_000)
    |> add(test_nft_policy, state_nft_name, 1)
    |> add(#"ee", #"544f4b", 100)
  let state_in = test_input(
    test_oref(1),
    test_script_addr(),
    state_in_value,
    InlineDatum(test_state(0, 0, 5, False)),
  )
  let state_out = test_output(
    test_script_addr(),
    state_in_value,
    InlineDatum(test_state(2_000_000, 5_000_000, 6, False)),
  )
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), state_in],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      state_out,
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test agent_spend_negative_window_spend_fails() fail {
  // RT08-F4: a crafted setup initialised window_spend negative. The
  // arithmetic is self-consistent (-100,000,000 + 5,000,000), so only
  // an explicit non-negativity check stops the inflated window cap.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(0, -100_000_000, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, -95_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs_with_state(tx, test_state(0, -100_000_000, 5, False))
}

test owner_freeze_phantom_state_fails() fail {
  // 05-F1: a decoy SpendState UTXO WITHOUT the State NFT. A freeze
  // against it must be rejected, or the owner can be shown a
  // "confirmed freeze" while the genuine wallet stays active.
  let phantom_in = test_input(
    test_oref(1),
    test_script_addr(),
    from_lovelace(2_000_000),
    InlineDatum(test_state(0, 0, 5, False)),
  )
  let phantom_out = test_output(
    test_script_addr(),
    from_lovelace(2_000_000),
    InlineDatum(test_state(0, 0, 6, True)),
  )
  let tx = Transaction {
    ..placeholder,
    inputs: [phantom_in],
    outputs: [phantom_out],
    validity_range: between(2_000_000, 3_000_000),
    extra_signatories: [test_owner],
  }
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, False)),
    OwnerFreeze,
    test_oref(1),
    tx,
  )
}
