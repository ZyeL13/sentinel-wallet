// RT-08 mock-confirmation tests for Sol run-01 findings (SCRATCH ONLY).
// Append to the /tmp stress copy of sentinel.ak (never to production).
// Each `test` (no `fail`) means: the validator ACCEPTS the tx, i.e. the
// Sol finding is mock-CONFIRMED. A `fail` test means the validator
// REJECTS it (defence holds).

// --- RT08-F1a: AgentSpend rewrites the WalletFunds continuation owner ---
test stress_rt08_f1a_funds_owner_rewrite_passes() {
  // Canonical 5M spend, except the WalletFunds change output names the
  // AGENT (test_agent = #"bb") as owner instead of the policy owner.
  // Neither agent_spend_wallet nor agent_spend_state compares the funds
  // output's owner with the input owner or the policy owner.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_output(
        test_script_addr(),
        from_lovelace(95_000_000),
        InlineDatum(WalletFunds { owner_pkh: test_agent }),
      ),
      test_agent_change_out(),
    ],
  }
  both_agent_runs_with_state(tx, test_state(0, 0, 5, False))
}

// --- RT08-F1b: OwnerRecover by the agent after the F1a rewrite ---
test stress_rt08_f1b_agent_recovery_passes() {
  // The rewritten continuation (95M, owner = agent) is consumed with
  // OwnerRecover, signed only by the agent, paying everything to the
  // agent. owner_recover takes authority from the datum, not the policy.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [
      test_input(
        test_oref(0),
        test_script_addr(),
        from_lovelace(95_000_000),
        InlineDatum(WalletFunds { owner_pkh: test_agent }),
      ),
    ],
    reference_inputs: [],
    outputs: [test_pay_out(95_000_000, test_agent)],
    extra_signatories: [test_agent],
  }
  sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_agent }),
    OwnerRecover,
    test_oref(0),
    tx,
  )
}

// --- RT08-F3: AgentSpend strips non-STATE native assets from the state ---
test stress_rt08_f3_state_assets_to_agent_passes() {
  // Genuine state UTXO carries 100 TOK (policy #"ee") besides the NFT.
  // The spend forwards NFT + lovelace to the state continuation, sends
  // all 100 TOK to the agent, and both runs still pass: the state value
  // check is lovelace-only and agent outputs are excluded from the
  // ADA-only / destination checks.
  let state_in_value =
    from_lovelace(2_000_000)
      |> add(test_nft_policy, state_nft_name, 1)
      |> add(#"ee", #"544f4b", 100)
  let agent_change_with_tok =
    test_output(
      from_verification_key(test_agent),
      from_lovelace(9_000_000) |> add(#"ee", #"544f4b", 100),
      NoDatum,
    )
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [
      test_funds_in(),
      test_input(
        test_oref(1),
        test_script_addr(),
        state_in_value,
        InlineDatum(test_state(0, 0, 5, False)),
      ),
    ],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out(),
      agent_change_with_tok,
    ],
  }
  both_agent_runs_with_state(tx, test_state(0, 0, 5, False))
}

// --- RT08-F2a: datum-hash funds input is omitted from accounting ---
test stress_rt08_f2a_hashed_funds_omitted() fail {
  // A tx whose ONLY funds input carries a DatumHash is rejected: the
  // singleton expectation on funds_inputs_full fails because the helper
  // only decodes InlineDatum. This confirms the OMISSION direction only;
  // it does not prove the ledger dispatches a hashed input with its
  // resolved datum (that needs compiled-context evaluation).
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [
      test_input(
        test_oref(0),
        test_script_addr(),
        from_lovelace(100_000_000),
        DatumHash(#"00"),
      ),
      test_state_in(0, 0, 5, False),
    ],
  }
  both_agent_runs_with_state(tx, test_state(0, 0, 5, False))
}

// --- RT08-F2b: CONDITIONAL — hashed funds input unaccounted when dispatched ---
test stress_rt08_f2b_hashed_funds_unaccounted_passes() {
  // CONDITIONAL on the compiled-context question: IF the ledger
  // dispatches the hashed input H with its resolved WalletFunds datum,
  // THEN all three runs account only for the inline F and H's 200M
  // flows to the agent uncounted. The mock supplies H's datum by hand,
  // so this confirms the accounting conditional, not the dispatch.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [
      test_funds_in(),
      test_input(
        test_oref(2),
        test_script_addr(),
        from_lovelace(200_000_000),
        DatumHash(#"00"),
      ),
      test_state_in(0, 0, 5, False),
    ],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_change_out(),
      test_output(
        from_verification_key(test_agent),
        from_lovelace(209_000_000),
        NoDatum,
      ),
    ],
  }
  let w_f =
    sentinel.spend(
      test_nft_policy,
      test_nft_name,
      Some(WalletFunds { owner_pkh: test_owner }),
      AgentSpend,
      test_oref(0),
      tx,
    )
  // H's run, AS IF the ledger resolved its datum hash to WalletFunds.
  let w_h =
    sentinel.spend(
      test_nft_policy,
      test_nft_name,
      Some(WalletFunds { owner_pkh: test_owner }),
      AgentSpend,
      test_oref(2),
      tx,
    )
  let s =
    sentinel.spend(
      test_nft_policy,
      test_nft_name,
      Some(test_state(0, 0, 5, False)),
      AgentSpend,
      test_oref(1),
      tx,
    )
  w_f && w_h && s
}

// --- RT08-F4: negative initial window_spend permits over-cap spending ---
test stress_rt08_f4_negative_initial_window_passes() {
  // State initialized with window_spend = -100,000,000 (crafted setup;
  // the mint policy never inspects the state datum). A 10,000,000 spend
  // leaves window_spend at -90,000,000, still under the 50,000,000 cap —
  // so six such spends (60M in one window) would all pass. The spend
  // itself is otherwise canonical.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [
      test_funds_in(),
      test_state_in(0, -100_000_000, 5, False),
    ],
    outputs: [
      test_pay_out(10_000_000, test_dest_a),
      test_state_out(2_000_000, -90_000_000, 6, False),
      test_wallet_change_out(90_000_000),
      test_agent_change_out(),
    ],
  }
  both_agent_runs_with_state(tx, test_state(0, -100_000_000, 5, False))
}
