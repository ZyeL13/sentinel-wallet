// RED TEAM 01 — adversarial stress tests (scratch copy only, NOT production).
//
// HOW TO RUN (reproducibility):
//   1. cp -r contracts/ /tmp/stress-contracts/
//   2. In the copy's validators/sentinel.ak, extend the interval import to
//      `use aiken/interval.{after, before, is_entirely_before, ...}`.
//   3. Append this file to the copy's validators/sentinel.ak.
//   4. cd /tmp/stress-contracts && aiken check
//      Expected: 84 checks (59 production + 25 stress), 0 errors, 0 warnings.
//      These tests must NEVER be appended to the production file: they call
//      the validator's private helpers (spend, agent_spend_wallet, ...)
//      directly, which is only possible inside the same module.
// The S1/S6/S7/S8 attack tests were FLIPPED to `fail` by the RT-01 /
// RT06-01 / RT-03 / RT-04 / RT-07 fix (2026-11-30): they now prove the
// validator REJECTS the attack. S9 is new: the owner-signed mixed
// redeemer (RT06-01, proven live on Preprod). Plain `test` = the
// validator ACCEPTS the tx (attack succeeds). `test ... fail` = the
// validator REJECTS it (defence holds).
// ---------------------------------------------------------------------------

// --- S1: forged spending-state UTXO (window/cooldown/nonce reset) ---

test stress_planted_state_rejected() fail {
  // POST-FIX (RT-01): the state input was NEVER created by setup: nonce
  // 999, window_spend 0, last_spend_ms 0, frozen False — and, crucially,
  // it carries NO State NFT. The one-shot mint created exactly one
  // STATE token, which lives on the genuine state UTXO; a planted input
  // cannot carry one, so both runs reject it at the NFT check.
  // (Mock limitation, stated honestly: had the planted input carried the
  // token, the mock would still accept it — token UNIQUENESS is a
  // ledger property enforced by the mint policy, not by this validator.
  // The mock proves the validator requires the token; the mint policy
  // tests prove only one token can ever exist.)
  let forged = test_state(0, 0, 999, False)
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [
      test_funds_in(),
      test_input(
        test_oref(1),
        test_script_addr(),
        from_lovelace(2_000_000),
        InlineDatum(forged),
      ),
    ],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_output(
        test_script_addr(),
        from_lovelace(2_000_000),
        InlineDatum(test_state(2_000_000, 5_000_000, 1000, False)),
      ),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs_with_state(tx, forged)
}

test stress_window_cap_blocks_honest_state() fail {
  // Control for S1: the SAME 5,000,000 spend against the honest state
  // (46,000,000 already spent, cap 50,000,000) is rejected — 51M > 50M.
  // The planted state flips this verdict to ACCEPT (see test above).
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

// --- S2: cooldown via backdated validity lower bound ---

test stress_cooldown_backdated_lb_passes() {
  // Spend #1 backdated its validity lower bound to T-1h, so it recorded
  // last_spend_ms = T-1h. Spend #2 (this tx) has lb = T and passes the
  // 1h cooldown with ZERO real elapsed time: the validator's only clock
  // is the attacker-chosen lower bound. (Rollover also applies here:
  // lb 1.6e12 >> window end 433,000,000, so the new window starts at lb.)
  let t = 1_600_000_000_000
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(t - 3_600_000, 0, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(t, t, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
    validity_range: between(t, t + 1_000_000),
  }
  both_agent_runs_with_state(tx, test_state(t - 3_600_000, 0, 5, False))
}

test stress_cooldown_honest_lb_fails() fail {
  // Control for S2: the same transition with an HONEST lower bound —
  // last spend 1 second ago, lb = now — is rejected by the cooldown.
  let t = 1_600_000_000_000
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(t - 1_000, 0, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(t, t, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
    validity_range: between(t, t + 1_000_000),
  }
  both_agent_runs_with_state(tx, test_state(t - 1_000, 0, 5, False))
}

test stress_cooldown_exact_boundary_passes() {
  // lb == old_last + cooldown exactly: >= boundary, passes.
  let t = 1_600_000_000_000
  let lb = t + 3_600_000
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(t, 0, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(lb, lb, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
    validity_range: between(lb, lb + 1_000_000),
  }
  both_agent_runs_with_state(tx, test_state(t, 0, 5, False))
}

test stress_cooldown_one_ms_short_fails() fail {
  // lb == old_last + cooldown - 1: one millisecond short, rejected.
  let t = 1_600_000_000_000
  let lb = t + 3_600_000 - 1
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(t, 0, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(lb, lb, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
    validity_range: between(lb, lb + 1_000_000),
  }
  both_agent_runs_with_state(tx, test_state(t, 0, 5, False))
}

// --- S3: window rollover boundary ---

test stress_rollover_exact_boundary_passes() {
  // lb == window_start + window_ms exactly (433,000,000): rollover.
  // Old spent 46M would exceed the 50M cap without the rollover.
  let lb = 433_000_000
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(0, 46_000_000, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(lb, lb, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
    validity_range: between(lb, lb + 1_000_000),
  }
  both_agent_runs_with_state(tx, test_state(0, 46_000_000, 5, False))
}

test stress_rollover_one_ms_short_fails() fail {
  // lb == window_start + window_ms - 1: no rollover, 46M + 5M = 51M > cap.
  let lb = 432_999_999
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(0, 46_000_000, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(lb, 1_000_000, 51_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
    validity_range: between(lb, lb + 1_000_000),
  }
  both_agent_runs_with_state(tx, test_state(0, 46_000_000, 5, False))
}

// --- S4: expiry boundary (whole-interval check) ---

test stress_expiry_ub_equals_expiry_fails() fail {
  // Validity upper bound == agent expiry exactly. Aiken's `between` is
  // CLOSED [lb, ub], so `is_entirely_before` needs ub < expiry strictly
  // and this tx is rejected. The boundary is strict: execution AT the
  // expiry millisecond is not permitted. (On the real ledger the upper
  // bound is the start of the invalidHereafter slot and exclusive, so a
  // tx whose invalidHereafter slot starts exactly at expiry would pass
  // `ub <= expiry` — execution is still strictly before expiry either
  // way. No bypass in either semantics.)
  let lb = 1_699_999_000_000
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(0, 0, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(lb, lb, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
    validity_range: between(lb, 1_700_000_000_000),
  }
  both_agent_runs(tx)
}

test stress_expiry_ub_one_ms_before_passes() {
  // Companion: upper bound one millisecond before expiry passes.
  let lb = 1_699_999_000_000
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(0, 0, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(lb, lb, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
    validity_range: between(lb, 1_699_999_999_999),
  }
  both_agent_runs(tx)
}

test stress_expiry_backdated_lb_still_fails() fail {
  // lb is BEFORE expiry but ub is AFTER it: the whole-interval check
  // (`is_entirely_before`) rejects. Backdating the lower bound alone
  // cannot bypass expiry — the upper bound is what binds it.
  let lb = 1_699_000_000_000
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(0, 0, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(lb, lb, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
    validity_range: between(lb, 1_700_000_000_001),
  }
  both_agent_runs(tx)
}

test stress_expiry_unbounded_upper_fails() fail {
  // No invalid_hereafter (upper bound +inf): not entirely before expiry.
  let tx = Transaction {
    ..test_base_tx(),
    validity_range: after(2_000_000),
  }
  both_agent_runs(tx)
}

test stress_validity_unbounded_lower_fails() fail {
  // No invalid_before (lower bound -inf): `validity_lower_ms` errors.
  let tx = Transaction {
    ..test_base_tx(),
    validity_range: before(3_000_000),
  }
  both_agent_runs(tx)
}

// --- S5: mixed redeemers across the two script inputs ---

test stress_mixed_redeemer_freeze_on_funds_fails() fail {
  // Funds input runs OwnerFreeze, state input runs AgentSpend. The
  // freeze branch requires a SpendState datum, so the funds run errors.
  let tx = test_base_tx()
  let funds_run = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_owner }),
    OwnerFreeze,
    test_oref(0),
    tx,
  )
  let state_run = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, False)),
    AgentSpend,
    test_oref(1),
    tx,
  )
  funds_run && state_run
}

test stress_mixed_redeemer_recover_on_funds_fails() fail {
  // Funds input runs OwnerRecover (needs the OWNER's signature), state
  // input runs AgentSpend. Agent-only signatures: the recover run fails.
  let tx = test_base_tx()
  let funds_run = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_owner }),
    OwnerRecover,
    test_oref(0),
    tx,
  )
  let state_run = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, False)),
    AgentSpend,
    test_oref(1),
    tx,
  )
  funds_run && state_run
}

test stress_mixed_redeemer_freeze_on_state_fails() fail {
  // Funds input runs AgentSpend (fully validated), state input runs
  // OwnerFreeze (needs the OWNER's signature). Agent-only: fails.
  let tx = test_base_tx()
  let funds_run = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_owner }),
    AgentSpend,
    test_oref(0),
    tx,
  )
  let state_run = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, False)),
    OwnerFreeze,
    test_oref(1),
    tx,
  )
  funds_run && state_run
}

// --- S6: admin_transition does not conserve state value ---

test stress_freeze_shrinks_state_value_fails() fail {
  // POST-FIX (RT-03): freeze consumes a 2,000,000-lovelace state UTXO
  // and recreates it holding only 1,000,000 — datum fields are all
  // correct, nonce +1, frozen flipped. The admin transition now
  // conserves the state UTXO's FULL value, so the run rejects.
  let tx = Transaction {
    ..placeholder,
    inputs: [test_state_in(0, 0, 5, False)],
    outputs: [
      test_output(
        test_script_addr(),
        from_lovelace(1_000_000),
        InlineDatum(test_state(0, 0, 6, True)),
      ),
    ],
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

// --- S7: datum owner_pkh is never authenticated against the policy ---

test stress_state_owner_not_policy_owner_fails() fail {
  // POST-FIX (RT-04): the consumed state claims owner = a STRANGER, yet
  // the spend is rejected — both runs now compare the state datum's
  // owner_pkh to the policy's. (The forged input DOES carry the State
  // NFT here, so the test isolates the owner check rather than the
  // NFT check: the rejection is for the owner mismatch, not the token.)
  let forged_owner = SpendState {
    owner_pkh: test_stranger,
    last_spend_ms: 0,
    window_start_ms: 1_000_000,
    window_spend: 0,
    nonce: 5,
    frozen: False,
  }
  let new_state = SpendState {
    owner_pkh: test_stranger,
    last_spend_ms: 2_000_000,
    window_start_ms: 1_000_000,
    window_spend: 5_000_000,
    nonce: 6,
    frozen: False,
  }
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [
      test_funds_in(),
      test_input(
        test_oref(1),
        test_script_addr(),
        from_lovelace(2_000_000)
          |> add(test_nft_policy, state_nft_name, 1),
        InlineDatum(forged_owner),
      ),
    ],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_output(
        test_script_addr(),
        from_lovelace(2_000_000)
          |> add(test_nft_policy, state_nft_name, 1),
        InlineDatum(new_state),
      ),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs_with_state(tx, forged_owner)
}

test stress_funds_owner_not_policy_owner_passes() {
  // The consumed funds UTXO claims owner = a STRANGER, yet the spend
  // passes: the wallet run ignores the funds datum's owner_pkh entirely.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [
      test_input(
        test_oref(0),
        test_script_addr(),
        from_lovelace(100_000_000),
        InlineDatum(WalletFunds { owner_pkh: test_stranger }),
      ),
      test_state_in(0, 0, 5, False),
    ],
  }
  let wallet = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_stranger }),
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

// --- S8: exact caps, zero-spend, duplicate outputs ---

test stress_spend_exactly_max_tx_passes() {
  // spend == max_tx_lovelace exactly (10,000,000): passes.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(10_000_000, test_dest_a),
      test_state_out(2_000_000, 10_000_000, 6, False),
      test_wallet_change_out(90_000_000),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test stress_window_exactly_max_passes() {
  // old window_spend 45M + spend 5M == max_window 50M exactly: passes.
  let tx = Transaction {
    ..test_base_tx(),
    inputs: [test_funds_in(), test_state_in(0, 45_000_000, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 50_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs_with_state(tx, test_state(0, 45_000_000, 5, False))
}

test stress_zero_spend_rejected() fail {
  // POST-FIX (RT-07): no external payment at all (spend = 0) — the state
  // must no longer advance (nonce +1, last_spend_ms = lb) for free.
  // Both runs now require spend > 0.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_state_out(2_000_000, 0, 6, False),
      test_wallet_change_out(100_000_000),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test stress_two_state_outputs_fail() fail {
  // A second SpendState output (bogus fields) alongside the correct one:
  // exactly-one state output is enforced.
  let tx = Transaction {
    ..test_base_tx(),
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out(2_000_000, 5_000_000, 6, False),
      test_state_out(2_000_000, 0, 99, False),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs(tx)
}

test stress_negative_window_policy_passes() {
  // Policy with window_ms = -1: EVERY spend "rolls over"
  // (lb >= start + (-1) always), so the window cap never binds — the
  // 46M already spent is discarded and this 5M spend passes. Only the
  // owner can write such a policy, so this is a policy-sanity gap, not
  // an agent bypass — but the validator cannot reject it (it never
  // sees policy creation).
  let policy = PolicyDatum { ..test_policy(), window_ms: -1 }
  let tx = Transaction {
    ..test_base_tx(),
    reference_inputs: [test_policy_ref(policy)],
    inputs: [test_funds_in(), test_state_in(0, 46_000_000, 5, False)],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(2_000_000, 2_000_000, 5_000_000, 6, False),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  both_agent_runs_with_state(tx, test_state(0, 46_000_000, 5, False))
}

// --- S9: mixed redeemer, owner-signed (RT06-01, proven live on Preprod) ---

test stress_mixed_redeemer_owner_signed_freeze_spend_fails() fail {
  // The L2a live attack, in mock form: the funds input runs AgentSpend
  // while the state input runs OwnerFreeze, AND the owner signed the
  // freeze — so the old admin_transition alone would accept its half.
  // The state output is built to satisfy every admin field check
  // (counters preserved, nonce +1, frozen flipped, value conserved),
  // so the ONLY things rejecting this tx are the two new gates:
  //  - the wallet run's co-execution lock: the state input's recorded
  //    redeemer is OwnerFreeze, not AgentSpend;
  //  - the freeze run's no-funds rule: the tx also spends wallet funds.
  let agent_redeemer: Data = AgentSpend
  let freeze_redeemer: Data = OwnerFreeze
  let tx = Transaction {
    ..test_base_tx(),
    redeemers: [
      Pair(Spend(test_oref(0)), agent_redeemer),
      Pair(Spend(test_oref(1)), freeze_redeemer),
    ],
    extra_signatories: [test_agent, test_owner],
    outputs: [
      test_pay_out(5_000_000, test_dest_a),
      test_state_out_full(0, 1_000_000, 0, 6, True),
      test_change_out(),
      test_agent_change_out(),
    ],
  }
  let funds_run = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(WalletFunds { owner_pkh: test_owner }),
    AgentSpend,
    test_oref(0),
    tx,
  )
  let state_run = sentinel.spend(
    test_nft_policy,
    test_nft_name,
    Some(test_state(0, 0, 5, False)),
    OwnerFreeze,
    test_oref(1),
    tx,
  )
  funds_run && state_run
}
