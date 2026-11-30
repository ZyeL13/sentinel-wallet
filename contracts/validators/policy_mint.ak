use aiken/collection/list
use cardano/address.{from_verification_key}
use cardano/assets.{PolicyId, add, flatten, from_asset, from_lovelace, zero}
use cardano/transaction.{
  Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}

/// Sentinel Wallet — one-shot Policy NFT mint policy.
///
/// The Policy NFT is the on-chain identity anchor for a Sentinel wallet's
/// Policy UTXO: the spend validator trusts a reference input's datum only
/// when that input carries exactly one token of this policy named
/// "SENTINEL". Uniqueness comes from the seed UTXO: a UTXO can be spent
/// only once, so binding the mint to spending `seed` makes the NFT
/// one-shot — no second token of this policy can ever be minted.
///
/// Redeemer is ignored (any `Data` is accepted); the seed-spend and the
/// exact-mint checks below are the whole security of this policy.
/// Asset name of the Policy NFT ("SENTINEL" as UTF-8 bytes).
pub const sentinel_token_name: ByteArray = #"53454e54494e454c"

validator policy_mint(seed: OutputReference) {
  mint(_redeemer: Void, policy_id: PolicyId, tx: Transaction) {
    // The seed UTXO must be spent in this transaction. Since a UTXO can
    // be spent only once, this bounds the policy to a single mint.
    let seed_spent = list.any(
      tx.inputs,
      fn(input) { input.output_reference == seed },
    )

    // Exactly one token named "SENTINEL" under this policy, and nothing
    // else minted or burned in the whole transaction.
    let minted = flatten(tx.mint)
    let exact_mint = minted == [(policy_id, sentinel_token_name, 1)]

    seed_spent && exact_mint
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

fn mock_oref(index: Int) -> OutputReference {
  OutputReference { transaction_id: #"00", output_index: index }
}

fn mock_input(ref: OutputReference) -> Input {
  Input {
    output_reference: ref,
    output: Output {
      address: from_verification_key(#"aa"),
      value: from_lovelace(2_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

test mint_happy_path() {
  let seed = mock_oref(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(seed)],
    mint: from_asset(#"cc", sentinel_token_name, 1),
  }
  policy_mint.mint(seed, Void, #"cc", tx)
}

test mint_without_seed_spent() fail {
  let seed = mock_oref(0)
  let other = mock_oref(1)
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(other)],
    mint: from_asset(#"cc", sentinel_token_name, 1),
  }
  policy_mint.mint(seed, Void, #"cc", tx)
}

test mint_quantity_two() fail {
  let seed = mock_oref(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(seed)],
    mint: from_asset(#"cc", sentinel_token_name, 2),
  }
  policy_mint.mint(seed, Void, #"cc", tx)
}

test mint_wrong_name() fail {
  let seed = mock_oref(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(seed)],
    mint: from_asset(#"cc", #"4f54574552", 1),
  }
  policy_mint.mint(seed, Void, #"cc", tx)
}

test mint_extra_asset() fail {
  let seed = mock_oref(0)
  let minted = from_asset(#"cc", sentinel_token_name, 1)
    |> add(#"dd", #"4558545241", 5)
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_input(seed)],
    mint: minted,
  }
  policy_mint.mint(seed, Void, #"cc", tx)
}

test mint_net_zero() fail {
  // A net-zero mint is not a mint: flatten must see exactly
  // [(policy, "SENTINEL", 1)].
  let seed = mock_oref(0)
  let tx = Transaction { ..placeholder, inputs: [mock_input(seed)], mint: zero }
  policy_mint.mint(seed, Void, #"cc", tx)
}
