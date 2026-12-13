I’ll read the validator, its called helpers, and the stress-test transaction builders, then produce the numbered inventory with exact code quotes and line citations. I’ll keep all reads within the paths you specified and make no file changes.
1. SpendState datum fields and agent_spend_state transitions

The SpendState fields are `owner_pkh`, `last_spend_ms`, `window_start_ms`, `window_spend`, `nonce`, and `frozen`. Quote: `SpendState { owner_pkh: VerificationKeyHash, last_spend_ms: Int, window_start_ms: Int, window_spend: Int, nonce: Int, frozen: Bool }` (`contracts/validators/sentinel.ak:53-60`).

For `agent_spend_state`, the input datum is decoded into those six fields, and the output datum is decoded into corresponding `new_*` fields (`contracts/validators/sentinel.ak:429-448`).

- `owner_pkh`: the input owner must equal `policy.owner_pkh`, and the output owner must equal the input owner. Quote: `old_owner == policy.owner_pkh` and `new_owner == old_owner` (`contracts/validators/sentinel.ak:466-472`).
- `last_spend_ms`: the output must equal `lb`. Quote: `new_last == lb` (`contracts/validators/sentinel.ak:473`).
- `window_start_ms`: the output must equal `expected_start`. Quote: `new_start == expected_start` (`contracts/validators/sentinel.ak:461-462, 474`).
- `window_spend`: the output must equal `expected_spend` and be no greater than `policy.max_window_spending`. Quote: `new_spend == expected_spend` and `new_spend <= policy.max_window_spending` (`contracts/validators/sentinel.ak:462, 475-476`).
- `nonce`: the output must equal the input plus one. Quote: `new_nonce == old_nonce + 1` (`contracts/validators/sentinel.ak:472`).
- `frozen`: the input and output must both be `False`. Quote: `!old_frozen && !new_frozen` (`contracts/validators/sentinel.ak:469-470`).

2. Window and cooldown arithmetic

The `now` value used by `agent_spend_state` is the finite lower bound of the transaction’s validity range: `expect Finite(lb) = tx.validity_range.lower_bound.bound_type`, followed by `lb` (`contracts/validators/sentinel.ak:295-298, 419`).

- Rollover condition: `let rolled = lb >= old_start + policy.window_ms`. This is non-strict (`>=`) (`contracts/validators/sentinel.ak:460`).
- Expected window start: `let expected_start = if rolled { lb } else { old_start }` (`contracts/validators/sentinel.ak:461`).
- Expected window spend: `let expected_spend = if rolled { spend } else { old_spend + spend }` (`contracts/validators/sentinel.ak:462`).
- Cooldown condition: `old_last == 0 || lb >= old_last + policy.cooldown_ms`. The time comparison is non-strict (`>=`); `old_last == 0` is equality (`contracts/validators/sentinel.ak:464`).

3. Spend amount

The selected outputs are passed to `external_spend`; the amount is the sum of their lovelace: `outputs |> list.foldl(0, fn(o, acc) { acc + lovelace_of(o.value) })` (`contracts/validators/sentinel.ak:264-268`). Both functions compute it as `let ext = spend_outputs(tx, own_addr, policy.agent_pkh)` followed by `let spend = external_spend(ext)` (`contracts/validators/sentinel.ak:381-382, 452-453`).

In `agent_spend_wallet`, the range check is `spend > 0 && spend <= policy.max_tx_lovelace`: strictly greater than zero and non-strictly no greater than the per-transaction policy cap (`contracts/validators/sentinel.ak:385-387`).

In `agent_spend_state`, the check is `spend > 0`, and the computed cumulative window spend must satisfy `new_spend <= policy.max_window_spending` (`contracts/validators/sentinel.ak:454-456, 475-476`).

4. Transaction output requirements

`funds_outputs` selects outputs whose address equals `own_addr` and whose inline datum decodes as `WalletFunds` (`contracts/validators/sentinel.ak:193-203; 151-179`). `state_outputs_full` selects outputs whose address equals `own_addr` and whose inline datum decodes as `SpendState` (`contracts/validators/sentinel.ak:217-227; 151-179`).

For `agent_spend_wallet`:

- Exactly one selected state output is required. Its value must contain exactly one State NFT under `nft_policy`, and its datum must decode as `SpendState` with a `nonce` that is checked against the input nonce. Quotes: `expect [state_out] = state_outs`, `expect has_state_nft(state_out.value, nft_policy)`, and `expect Some(SpendState { nonce: new_nonce, .. }) = as_sentinel_datum(state_out.datum)` (`contracts/validators/sentinel.ak:371-377`; NFT quantity check: `311-313`).
- Exactly one selected wallet-funds output is required; its value is subject to the funds conservation checks in section 5. Quote: `expect [fund_out] = fund_outs` (`contracts/validators/sentinel.ak:396-401`).
- `spend_outputs` selects outputs with `o.address != own_addr`, excluding outputs whose payment credential is the agent’s verification key; script payment credentials are included. Quote: `o.address != own_addr`, `VerificationKey(pkh) -> pkh != agent`, `Script(_) -> True` (`contracts/validators/sentinel.ak:249-262`).
- On those selected outputs, `destinations_allowed` requires a verification-key payment credential in `policy.allowed_destinations` and rejects script credentials; `outputs_ada_only` requires zero non-lovelace assets. Quotes: `VerificationKey(pkh) -> list.has(allowed, pkh)`, `Script(_) -> False`, and `is_zero(without_lovelace(o.value))` (`contracts/validators/sentinel.ak:270-290`). Their total lovelace is subject to section 3’s range check.

For `agent_spend_state`:

- Exactly one selected state output is required, with exactly one State NFT and a SpendState datum whose fields satisfy section 1. Quotes: `expect [state_out] = state_outs_full`, `expect has_state_nft(state_out.value, nft_policy)`, and `expect Some(SpendState { ... }) = as_sentinel_datum(state_out.datum)` (`contracts/validators/sentinel.ak:438-448`; NFT quantity check: `311-313`).
- Exactly one selected wallet-funds output is required, subject to the funds conservation checks in section 5. Quote: `expect [fund_out] = fund_outs` (`contracts/validators/sentinel.ak:483-488`).
- It uses the same `spend_outputs` selection and computes their summed lovelace (`contracts/validators/sentinel.ak:249-268, 452-455`). In this function, that sum is checked for positivity and against the state window cap (`contracts/validators/sentinel.ak:455-477`); this function contains no destination-allow-list or ADA-only check.

For both functions, output datums are inspected only for outputs selected by the funds/state helpers. `spend_outputs` reads their address and, for the agent exclusion, payment credential; it does not inspect their datums (`contracts/validators/sentinel.ak:249-262`). Stress tests construct mock transactions using record updates such as `Transaction { ..test_base_tx(), inputs: [...], outputs: [...] }` and then call `both_agent_runs_with_state(tx, ...)` (`security/stress/stress_tests.ak:64-74`).

5. Funds and state value conservation

For the funds continuation output, `agent_spend_wallet` requires:
`lovelace_of(fund_out.value) == lovelace_of(fund_in.output.value) - spend`
and
`without_lovelace(fund_out.value) == without_lovelace(fund_in.output.value)` (`contracts/validators/sentinel.ak:398-401`).

`agent_spend_state` uses the same two expressions for the funds continuation (`contracts/validators/sentinel.ak:485-488`). The first compares lovelace; the second compares all non-lovelace assets. Together they constrain lovelace after the computed spend and require equality of the non-lovelace portions.

For the state continuation output in `agent_spend_state`, the expression is `lovelace_of(state_out.value) == lovelace_of(state_in.output.value)` (`contracts/validators/sentinel.ak:489-490`); it compares lovelace only. The state input and output separately must each carry exactly one State NFT (`contracts/validators/sentinel.ak:425-440`).

`agent_spend_wallet` has no state continuation value-conservation expression; it checks the State NFT on the state input and output (`contracts/validators/sentinel.ak:355-357, 371-377`).

6. Exact-count requirements on inputs

The helpers count inputs at `own_addr` whose inline datums decode to the indicated variant: `WalletFunds` for `funds_inputs_full`, and `SpendState` for `state_inputs_full` (`contracts/validators/sentinel.ak:181-215`).

- `agent_spend_wallet`: exactly one matching state input, via `expect [state_in] = state_ins` (`contracts/validators/sentinel.ak:355-357`), and exactly one matching funds input, via `expect [fund_in] = fund_ins` (`contracts/validators/sentinel.ak:394-395`).
- `agent_spend_state`: exactly one matching funds input, via `expect [fund_in] = fund_ins` (`contracts/validators/sentinel.ak:421-423`), and exactly one matching state input, via `expect [state_in] = state_ins` (`contracts/validators/sentinel.ak:425-428`).

For each singleton pattern, zero matches or two matches fail at `expect [name] = ...`, because the list is not a one-element list. Stress tests model duplicate state inputs with `inputs: [test_funds_in(), test_state_in(...), test_state_in(...)]` and duplicate funds inputs with `inputs: [test_funds_in(), funds2, test_state_in(...)]` (`security/stress/stress_tests.ak:1321-1348`).

7. Policy reference selection

`policy_from_refs` filters reference inputs to those where `quantity_of(input.output.value, nft_policy, nft_name) == 1`, then requires exactly one match with `expect [ref_input] = refs` (`contracts/validators/sentinel.ak:129-141`). Zero matches or two matching references fail at that singleton `expect` (`contracts/validators/sentinel.ak:134-141`). A reference with the wrong NFT policy/name, or with a quantity other than one, is not selected by the filter; if it is the only candidate, the singleton `expect` fails (`contracts/validators/sentinel.ak:134-138`).

The selected reference must have an inline datum, decode as `PolicyDatum`, and have `policy_version == 1`. Quotes: `expect InlineDatum(data) = ref_input.output.datum`, `expect policy: PolicyDatum = data`, and `expect policy.policy_version == 1` (`contracts/validators/sentinel.ak:138-141`).

8. State input redeemer

`state_input_redeemer` searches `tx.redeemers` for an entry whose purpose is `Spend(ref)` with `ref == state_ref`; other purposes return `False`. Quote: `Spend(ref) -> ref == state_ref`, `_ -> False` (`contracts/validators/sentinel.ak:323-332`). It requires a match with `expect Some(Pair(_, raw_redeemer)) = ...`; no match fails that `expect`. It then requires the raw data to decode as `SentinelRedeemer` with `expect redeemer: SentinelRedeemer = raw_redeemer`; a nondecoding value fails there (`contracts/validators/sentinel.ak:323-334`). The wallet spend additionally requires `AgentSpend` for that state input: `expect AgentSpend = state_input_redeemer(tx, state_in.output_reference)` (`contracts/validators/sentinel.ak:359-364`).

9. Mint requirements

`agent_spend_wallet` defines `let mint_ok = is_zero(tx.mint)` and includes `mint_ok` in its returned conjunction (`contracts/validators/sentinel.ak:388-390, 403`).

`agent_spend_state` has no mint check in its body; its return expression is `agent_ok && expiry_ok && spend_positive && transition_ok && conservation_ok && assets_ok && state_value_ok` (`contracts/validators/sentinel.ak:410-493`).

10. UNCONSTRAINED fields and values

UNCONSTRAINED: input `last_spend_ms`, `window_start_ms`, and `window_spend` in `agent_spend_wallet`; its input pattern uses `..` after selecting owner, frozen, and nonce (`contracts/validators/sentinel.ak:365-369`).

UNCONSTRAINED: output `owner_pkh`, `last_spend_ms`, `window_start_ms`, `window_spend`, and `frozen` in `agent_spend_wallet`; its output pattern selects only `nonce` (`contracts/validators/sentinel.ak:375-377`).

UNCONSTRAINED: the `WalletFunds.owner_pkh` datum field of the selected funds input and output in `agent_spend_wallet` and `agent_spend_state`; the helpers select the `WalletFunds` variant but do not compare that field (`contracts/validators/sentinel.ak:181-203`).

UNCONSTRAINED: state input/output lovelace equality and non-State-NFT asset quantities in `agent_spend_wallet`; it checks for the State NFT but has no state value-conservation expression (`contracts/validators/sentinel.ak:355-357, 371-377`).

UNCONSTRAINED: non-lovelace state input/output asset quantities other than the State NFT in `agent_spend_state`; the state value comparison is lovelace-only, with the State NFT checked separately (`contracts/validators/sentinel.ak:425-440, 489-490`).

UNCONSTRAINED: `tx.mint` in `agent_spend_state`; its return expression contains no mint predicate (`contracts/validators/sentinel.ak:489-493`).

UNCONSTRAINED: external output datums in both functions; the spend-output helper filters addresses and payment credentials, and the amount helper reads lovelace values, not datums (`contracts/validators/sentinel.ak:249-268`).

UNCONSTRAINED: external output stake credentials in `agent_spend_wallet`; the destination helper checks the payment credential (`VerificationKey(pkh) -> list.has(allowed, pkh)`) and does not compare the stake credential (`contracts/validators/sentinel.ak:276-284`).

UNCONSTRAINED: destination allow-list, ADA-only, and per-transaction cap checks in `agent_spend_state`; its external-output path computes `spend` and checks `spend > 0`, while destination and ADA-only predicates appear in `agent_spend_wallet` (`contracts/validators/sentinel.ak:379-387, 450-477`).

UNCONSTRAINED: `policy.allowed_asset_policies` in both agent spend functions; the field is present in `PolicyDatum`, while the wallet function’s asset check uses `outputs_ada_only(ext)` rather than that field (`contracts/validators/sentinel.ak:74-85, 381-384; 450-477`).
