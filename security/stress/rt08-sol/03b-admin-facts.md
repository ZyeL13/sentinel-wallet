I’ll read the validator, its called helpers, the SDK transaction builders, and the stress mocks within the permitted paths, then produce the numbered inventory with exact line citations.
The admin function compares the continuation’s full value and requires zero matching WalletFunds inputs. Recovery checks the owner signature, external output payment credentials, and mint value. I’m cross-checking the helper filters and SDK builders so the inventory distinguishes validator requirements from builder choices.
The admin field checks use the SpendState passed as the handler’s datum; the separately selected state input supplies the value being conserved. Recovery takes its owner key hash from the WalletFunds datum and does not read state or policy data. The SDK builders request signatures using policy.ownerPkh. I’ve also checked the stress mocks and am assembling the cited inventory.
1. admin_transition inputs

The spend handler first obtains own_addr from the input identified by own_ref: “let own_addr = resolve_input(tx.inputs, own_ref).address” (contracts/validators/sentinel.ak:95). resolve_input fails when no matching reference exists, through “[] -> fail”; it returns the first matching input’s output through “if head.output_reference == output_reference” and “head.output”. The resolver itself does not reject two matching references (contracts/build/packages/aiken-lang-stdlib/lib/cardano/transaction.ak:154-166).

The datum supplied to admin_transition must be Some(SpendState) containing owner_pkh, last_spend_ms, window_start_ms, window_spend, nonce, and frozen: “expect Some(SpendState {” through “}) = datum” (contracts/validators/sentinel.ak:508-515). WalletFunds and None fail this expectation.

state_inputs_full selects from tx.inputs using both “i.output.address == own_addr” and “Some(SpendState { .. }) -> True”; all other decoded shapes select False (contracts/validators/sentinel.ak:206-215). This compares the full Address, whose fields are “payment_credential” and “stake_credential” (contracts/build/packages/aiken-lang-stdlib/lib/cardano/address.ak:22-25).

The selected input must have an inline datum that decodes as SpendState. as_sentinel_datum examines “InlineDatum(data)”, attempts the typed SpendState match, and returns “None” for other representations or unsuccessful decoding (contracts/validators/sentinel.ak:151-179).

Exactly one input must match state_inputs_full: “let state_ins = state_inputs_full(tx, own_addr)” followed by “expect [state_in] = state_ins”. Zero matching inputs fail; two matching inputs fail (contracts/validators/sentinel.ak:526-527).

The state-input selector has no value predicate; its predicates are address equality and SpendState shape (contracts/validators/sentinel.ak:208-214). The selected input’s value subsequently participates in “state_out.value == state_in.output.value” (contracts/validators/sentinel.ak:534).

There must be zero matching funds inputs: “list.is_empty(funds_inputs_full(tx, own_addr))” (contracts/validators/sentinel.ak:519). The exact matching rules are detailed in section 5.

UNCONSTRAINED: tx.reference_inputs in admin_transition — the function does not inspect reference inputs or call policy_from_refs; its final condition is “no_funds_spent && owner_ok && direction_ok && state_value_ok && fields_ok && is_zero(tx.mint)” (contracts/validators/sentinel.ak:499-554).

SDK construction: buildFreezeTx explicitly adds input.stateUtxo as a script input with “.txIn(...utxoToInput(input.stateUtxo))” and “.txInInlineDatumPresent()”; it supplies collateral and selects owner inputs through “.txInCollateral(...utxoToInput(input.collateralUtxo))” and “.selectUtxosFrom(input.ownerUtxos)” (packages/sdk/src/txbuild.ts:388-398).


2. admin_transition outputs

state_outputs_full selects tx.outputs satisfying “o.address == own_addr” and “Some(SpendState { .. }) -> True” after as_sentinel_datum decoding (contracts/validators/sentinel.ak:218-227). Thus the continuation must use the same full Address and an inline datum decoding as SpendState; the inline decoding requirement comes from “InlineDatum(data)” and the typed SpendState match (contracts/validators/sentinel.ak:151-179).

Exactly one output must match: “let outs_full = state_outputs_full(tx, own_addr)” followed by “expect [state_out] = outs_full”. Zero matching outputs fail; two matching outputs fail (contracts/validators/sentinel.ak:528-529).

The continuation’s six datum fields are extracted from the selected output through “}) = as_sentinel_datum(state_out.datum)” and must satisfy fields_ok (contracts/validators/sentinel.ak:536-553). Their individual requirements are listed in section 3.

The exact value requirement is “let state_value_ok = state_out.value == state_in.output.value” (contracts/validators/sentinel.ak:534). This compares the full Assets value: lovelace plus every other asset. It does not project either value through lovelace_of; Assets is the multiasset structure containing “inner: Dict<PolicyId, Tokens>” (contracts/build/packages/aiken-lang-stdlib/lib/cardano/assets.ak:38-45).

UNCONSTRAINED: state continuation reference_script in admin_transition — output selection checks address and datum, and the continuation checks compare value and datum fields; reference_script is not inspected (contracts/validators/sentinel.ak:218-227, 499-554; exact value check: “state_out.value == state_in.output.value”).

SDK construction: the continuation uses “.txOut(sentinelAddress, [”, copies “lovelaceOf(input.stateUtxo)” and “…nonLovelaceAssets(input.stateUtxo)”, and attaches “.txOutInlineDatumValue(stateDatumOut, "Mesh")” (packages/sdk/src/txbuild.ts:402-406). nonLovelaceAssets copies entries selected by “a.unit !== "lovelace"” (packages/sdk/src/txbuild.ts:208-212).

Stress mock: stress_freeze_shrinks_state_value_fails is declared with “fail”, consumes “test_state_in(0, 0, 5, False)”, and constructs an output with “from_lovelace(1_000_000)” and “InlineDatum(test_state(0, 0, 6, True))” (security/stress/stress_tests.ak:343-355). The input helper constructs 2,000,000 lovelace plus one State NFT using “add(test_nft_policy, state_nft_name, 1)” (contracts/validators/sentinel.ak:695-706).


3. admin_transition datum fields

The old field values used in these comparisons come from the function’s supplied datum, through “}) = datum”; the new values come from the selected continuation datum, through “}) = as_sentinel_datum(state_out.datum)” (contracts/validators/sentinel.ak:508-515, 536-543).

owner_pkh: equality — “new_owner == owner_pkh” (contracts/validators/sentinel.ak:546).

last_spend_ms: equality — “new_last == last_spend_ms” (contracts/validators/sentinel.ak:547).

window_start_ms: equality — “new_start == window_start_ms” (contracts/validators/sentinel.ak:548).

window_spend: equality — “new_spend == window_spend” (contracts/validators/sentinel.ak:549).

nonce: exactly +1 — “new_nonce == nonce + 1” (contracts/validators/sentinel.ak:550).

frozen: must flip to the requested Boolean — “let direction_ok = frozen != freeze” and “new_frozen == freeze” (contracts/validators/sentinel.ak:524, 551). OwnerFreeze supplies True and OwnerUnfreeze supplies False, so freeze requires False -> True and unfreeze requires True -> False (contracts/validators/sentinel.ak:105-106).

All six input-to-output field relationships are constrained by the expressions above, and both direction_ok and fields_ok are required by the final conjunction (contracts/validators/sentinel.ak:545-553; exact quote: “direction_ok && state_value_ok && fields_ok”).

SDK construction: nextState starts with “…state”, then assigns “frozen: kind === "freeze"” and “nonce: state.nonce + 1” (packages/sdk/src/txbuild.ts:370-374).


4. admin_transition authorization

The exact requirement is “let owner_ok = list.has(tx.extra_signatories, owner_pkh)” (contracts/validators/sentinel.ak:521), and owner_ok must be True in the final conjunction (contracts/validators/sentinel.ak:553; exact quote: “no_funds_spent && owner_ok”).

The required owner_pkh comes from the SpendState supplied as datum: “expect Some(SpendState {” followed by “owner_pkh,” and ending with “}) = datum” (contracts/validators/sentinel.ak:508-515).

list.has implements membership through “head == elem || has(tail, elem)”; it does not require the signatory list to contain only that key (contracts/build/packages/aiken-lang-stdlib/lib/aiken/collection/list.ak:181-185).

UNCONSTRAINED: the relationship between PolicyDatum.owner_pkh and the SpendState owner in admin_transition — the function uses the datum-derived “owner_pkh” in “list.has(tx.extra_signatories, owner_pkh)” and does not read a PolicyDatum (contracts/validators/sentinel.ak:499-554, particularly 508-521).

SDK construction: buildFreezeTx requests “.requiredSignerHash(policy.ownerPkh)” (packages/sdk/src/txbuild.ts:396). Its inspection call also passes policy.ownerPkh as the proposed signer: “inspectOwnerAction(policy, state, kind, policy.ownerPkh)” (packages/sdk/src/txbuild.ts:366).


5. admin_transition and funds

The exact restriction is “let no_funds_spent = list.is_empty(funds_inputs_full(tx, own_addr))” (contracts/validators/sentinel.ak:519), and no_funds_spent is required by the final expression (contracts/validators/sentinel.ak:553; exact quote: “no_funds_spent && owner_ok”).

funds_inputs_full filters tx.inputs by “i.output.address == own_addr” and then accepts only “Some(WalletFunds { .. }) -> True”; every other decoding result selects False (contracts/validators/sentinel.ak:182-191).

The matching WalletFunds datum must be inline and decode successfully because as_sentinel_datum starts with “InlineDatum(data)” and attempts “data is WalletFunds { owner_pkh }: SentinelDatum”; missing, hashed, or unsuccessfully decoded datums return None (contracts/validators/sentinel.ak:151-179).

This filter matches WalletFunds inputs regardless of their owner_pkh or value: the owner fields are discarded by “WalletFunds { .. }”, and the filter contains no value predicate (contracts/validators/sentinel.ak:184-190). SpendState inputs do not match the funds filter because its only True branch is “Some(WalletFunds { .. }) -> True” (contracts/validators/sentinel.ak:187-188).

Zero matches satisfy the restriction. One or two matches make it False: list.is_empty is exactly “self == []” (contracts/build/packages/aiken-lang-stdlib/lib/aiken/collection/list.ak:207-209).

The stress mixed-redeemer mock is declared “test stress_mixed_redeemer_owner_signed_freeze_spend_fails() fail” and inherits “…test_base_tx()” (security/stress/stress_tests.ak:542, 554-555). That base transaction contains “inputs: [test_funds_in(), test_state_in(0, 0, 5, False)]” (contracts/validators/sentinel.ak:795). The mock includes “extra_signatories: [test_agent, test_owner]” and invokes the state run with “OwnerFreeze” (security/stress/stress_tests.ak:560, 576-583).


6. admin_transition and mint

The sole mint-field requirement in admin_transition is “is_zero(tx.mint)”, included directly in its final conjunction (contracts/validators/sentinel.ak:553).

is_zero compares the entire Assets value to zero: “pub fn is_zero(self: Assets) -> Bool” followed by “zero == self” (contracts/build/packages/aiken-lang-stdlib/lib/cardano/assets.ak:328-330). zero is “Assets { inner: dict.empty }” (contracts/build/packages/aiken-lang-stdlib/lib/cardano/assets.ak:48). Therefore the mint value must be empty across all policies and asset names, including entries representing burns.

UNCONSTRAINED: required State NFT presence and exact quantity in admin_transition — there is no has_state_nft call in this function; the relevant asset condition is only “state_out.value == state_in.output.value”, together with “is_zero(tx.mint)” (contracts/validators/sentinel.ak:499-554, particularly 534 and 553).


7. owner_recover inputs

The common spend handler resolves own_ref in tx.inputs and takes its address: “resolve_input(tx.inputs, own_ref).address” (contracts/validators/sentinel.ak:95). No matching reference fails through resolve_input’s “[] -> fail” branch (contracts/build/packages/aiken-lang-stdlib/lib/cardano/transaction.ak:158-165).

The OwnerRecover dispatch requires the supplied datum to match “Some(WalletFunds { owner_pkh })”, then calls “owner_recover(tx, own_addr, owner_pkh)”; every other datum case hits “_ -> fail” (contracts/validators/sentinel.ak:107-112).

owner_recover itself does not select or decode transaction inputs. Its body computes “owner_ok”, “ext”, and “all_to_owner”, then returns “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: WalletFunds input count beyond the common own_ref lookup in owner_recover — there is no funds_inputs_full call or singleton expectation in this function (contracts/validators/sentinel.ak:560-582; exact quote: “owner_ok && all_to_owner && is_zero(tx.mint)”).

UNCONSTRAINED: input value, including lovelace and other assets, in owner_recover — no input value is read or compared (contracts/validators/sentinel.ak:560-582; exact quote: “owner_ok && all_to_owner && is_zero(tx.mint)”).

UNCONSTRAINED: state-input presence in owner_recover — no state-input lookup occurs (contracts/validators/sentinel.ak:560-582; exact quote: “let ext = external_outputs(tx, own_addr)”).

UNCONSTRAINED: policy-reference-input presence and content in owner_recover — no reference-input lookup or policy_from_refs call occurs (contracts/validators/sentinel.ak:560-582; exact quote: “owner_ok && all_to_owner && is_zero(tx.mint)”).

UNCONSTRAINED: input datum storage form in owner_recover — dispatch requires the supplied Some(WalletFunds) value, but owner_recover does not require InlineDatum or call as_sentinel_datum on the input (contracts/validators/sentinel.ak:107-112, 560-582; exact quote: “Some(WalletFunds { owner_pkh })”).

The validator’s recovery mock uses “inputs: [test_funds_in()]” and “…placeholder” (contracts/validators/sentinel.ak:1529-1539). placeholder supplies “reference_inputs: []” (contracts/build/packages/aiken-lang-stdlib/lib/cardano/transaction.ak:231-237).

SDK construction: buildRecoverTx iterates “for (const utxo of input.walletUtxos)”, adds each as a script input, requires inline datum presence, and attaches “.txInRedeemerValue(mConStr3([]), "Mesh", ADMIN_EX_UNITS)” (packages/sdk/src/txbuild.ts:439-447). Its input datum is encoded with “ownerPkh: policy.ownerPkh” (packages/sdk/src/txbuild.ts:438).


8. owner_recover outputs

The exact external-output selection is “tx.outputs |> list.filter(fn(o) { o.address != own_addr })” (contracts/validators/sentinel.ak:235-237). It selects every output whose full Address differs from own_addr, without filtering by datum or value.

For every selected output, the exact requirement is:

“when o.address.payment_credential is {”
“VerificationKey(pkh) -> pkh == owner_pkh”
“Script(_) -> False”

These are the branches of the predicate passed to “list.all” (contracts/validators/sentinel.ak:572-580).

The required key hash comes from this invocation’s supplied WalletFunds datum, through “Some(WalletFunds { owner_pkh })” and “owner_recover(tx, own_addr, owner_pkh)” (contracts/validators/sentinel.ak:109-110).

There is no requirement for at least one external output: list.all returns “[] -> True” for an empty list (contracts/build/packages/aiken-lang-stdlib/lib/aiken/collection/list.ak:54-58), and recovery uses that helper for all_to_owner (contracts/validators/sentinel.ak:572).

UNCONSTRAINED: external-output stake_credential in owner_recover — the destination predicate examines only “o.address.payment_credential” (contracts/validators/sentinel.ak:560-582, particularly 575-577).

UNCONSTRAINED: external-output value, datum, and reference_script in owner_recover — the predicate compares only “pkh == owner_pkh” (contracts/validators/sentinel.ak:560-582, particularly 572-581).

UNCONSTRAINED: datum, value, reference_script, and count of outputs at own_addr in owner_recover — those outputs are excluded by “o.address != own_addr”, and the function contains no continuation-output check (contracts/validators/sentinel.ak:235-237, 560-582).

SDK construction: recoveredLovelace is the sum from “input.walletUtxos.reduce((s, u) => s + lovelaceOf(u), 0n)” (packages/sdk/src/txbuild.ts:431). The builder emits “.txOut(input.ownerAddress, [” containing recoveredLovelace and “…sumNonLovelaceAssets(input.walletUtxos)” (packages/sdk/src/txbuild.ts:453-457), and uses “.changeAddress(input.ownerAddress)” (packages/sdk/src/txbuild.ts:452).


9. owner_recover authorization

The exact authorization expression is “let owner_ok = list.has(tx.extra_signatories, owner_pkh)” (contracts/validators/sentinel.ak:570), required by “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:581).

The required owner_pkh is extracted from the supplied WalletFunds datum by “Some(WalletFunds { owner_pkh })” and passed directly to owner_recover (contracts/validators/sentinel.ak:109-110).

Membership is sufficient: list.has uses “head == elem || has(tail, elem)” (contracts/build/packages/aiken-lang-stdlib/lib/aiken/collection/list.ak:181-185).

SDK construction: buildRecoverTx requests “.requiredSignerHash(policy.ownerPkh)” (packages/sdk/src/txbuild.ts:450), and its inspection call is “inspectOwnerAction(policy, null, "recover", policy.ownerPkh, policy.ownerPkh)” (packages/sdk/src/txbuild.ts:427).


10. owner_recover and mint / expiry / frozen state

Mint must be zero: the exact return expression is “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:581). is_zero requires “zero == self”, with zero defined as an empty asset dictionary (contracts/build/packages/aiken-lang-stdlib/lib/cardano/assets.ak:48, 328-330).

UNCONSTRAINED: PolicyDatum.agent_expiry_ms in owner_recover — the function receives only tx, own_addr, and owner_pkh and does not obtain a policy or perform an expiry comparison (contracts/validators/sentinel.ak:560-582; exact quote: “owner_ok && all_to_owner && is_zero(tx.mint)”).

UNCONSTRAINED: tx.validity_range in owner_recover — the function does not inspect either validity bound or call an interval helper (contracts/validators/sentinel.ak:560-582; exact quote: “owner_ok && all_to_owner && is_zero(tx.mint)”).

UNCONSTRAINED: SpendState.frozen in owner_recover — the function does not read a SpendState datum or compare a frozen flag (contracts/validators/sentinel.ak:560-582; exact quote: “owner_ok && all_to_owner && is_zero(tx.mint)”).


11. Dispatch

Every spend invocation first performs “let own_addr = resolve_input(tx.inputs, own_ref).address” before dispatching (contracts/validators/sentinel.ak:95).

(Some(WalletFunds), AgentSpend): runs agent_spend_wallet. Exact quotes: “Some(WalletFunds { .. }) ->” and “agent_spend_wallet(tx, own_addr, policy_nft_policy, policy_nft_name)” (contracts/validators/sentinel.ak:97-100).

(Some(SpendState), AgentSpend): runs agent_spend_state. Exact quotes: “Some(SpendState { .. }) ->” and “agent_spend_state(tx, own_addr, policy_nft_policy, policy_nft_name)” (contracts/validators/sentinel.ak:101-102).

(None, AgentSpend): fails directly through “None -> fail” (contracts/validators/sentinel.ak:103).

(Some(SpendState), OwnerFreeze): runs admin_transition with True through “OwnerFreeze -> admin_transition(tx, own_addr, datum, True)” (contracts/validators/sentinel.ak:105).

(Some(WalletFunds), OwnerFreeze): runs admin_transition with True, then fails its “expect Some(SpendState {” expectation (contracts/validators/sentinel.ak:105, 508-515).

(None, OwnerFreeze): runs admin_transition with True, then fails the same “expect Some(SpendState {” expectation (contracts/validators/sentinel.ak:105, 508-515).

(Some(SpendState), OwnerUnfreeze): runs admin_transition with False through “OwnerUnfreeze -> admin_transition(tx, own_addr, datum, False)” (contracts/validators/sentinel.ak:106).

(Some(WalletFunds), OwnerUnfreeze): runs admin_transition with False, then fails its “expect Some(SpendState {” expectation (contracts/validators/sentinel.ak:106, 508-515).

(None, OwnerUnfreeze): runs admin_transition with False, then fails the same “expect Some(SpendState {” expectation (contracts/validators/sentinel.ak:106, 508-515).

(Some(WalletFunds), OwnerRecover): runs owner_recover with the datum’s owner_pkh. Exact quotes: “Some(WalletFunds { owner_pkh }) ->” and “owner_recover(tx, own_addr, owner_pkh)” (contracts/validators/sentinel.ak:107-110).

(Some(SpendState), OwnerRecover): fails directly through “_ -> fail” (contracts/validators/sentinel.ak:108-112).

(None, OwnerRecover): fails directly through “_ -> fail” (contracts/validators/sentinel.ak:108-112).

These exhaust the declared datum-option shapes and the redeemer constructors “AgentSpend”, “OwnerFreeze”, “OwnerUnfreeze”, and “OwnerRecover” (contracts/validators/sentinel.ak:45-68, 89-90). Other validator purposes reach “else(_) {” followed by “fail” (contracts/validators/sentinel.ak:116-118).


12. Explicit inventory of unconstrained fields and values

UNCONSTRAINED: tx.reference_inputs in admin_transition — no reference-input condition appears in the function; exact final check: “no_funds_spent && owner_ok && direction_ok && state_value_ok && fields_ok && is_zero(tx.mint)” (contracts/validators/sentinel.ak:499-554).

UNCONSTRAINED: PolicyDatum.owner_pkh as a comparison target in admin_transition — authorization uses the supplied state datum’s owner; exact quote: “list.has(tx.extra_signatories, owner_pkh)” (contracts/validators/sentinel.ak:499-554, particularly 508-521).

UNCONSTRAINED: tx.validity_range in admin_transition — no time bound is read; exact final check: “no_funds_spent && owner_ok && direction_ok && state_value_ok && fields_ok && is_zero(tx.mint)” (contracts/validators/sentinel.ak:499-554).

UNCONSTRAINED: PolicyDatum.agent_expiry_ms in admin_transition — no policy or expiry is read; exact final check: “no_funds_spent && owner_ok && direction_ok && state_value_ok && fields_ok && is_zero(tx.mint)” (contracts/validators/sentinel.ak:499-554).

UNCONSTRAINED: the state input’s absolute lovelace amount in admin_transition — the value requirement is equality with the continuation; exact quote: “state_out.value == state_in.output.value” (contracts/validators/sentinel.ak:499-554, particularly 534).

UNCONSTRAINED: required State NFT presence and exact quantity in admin_transition — no NFT-specific assertion appears; exact asset check: “state_out.value == state_in.output.value” (contracts/validators/sentinel.ak:499-554, particularly 534).

UNCONSTRAINED: an explicit equality between state_in.output_reference and own_ref in admin_transition — the selected input is accepted through “expect [state_in] = state_ins”, and the function has no own_ref parameter (contracts/validators/sentinel.ak:499-554, particularly 499-504 and 526-527).

UNCONSTRAINED: an explicit equality between the selected state input’s decoded datum fields and the supplied datum in admin_transition — old fields are extracted through “}) = datum”, while state_in supplies “state_in.output.value” (contracts/validators/sentinel.ak:499-554, particularly 508-515 and 534).

UNCONSTRAINED: reference_script on the selected state input and continuation in admin_transition — neither reference_script is inspected; exact comparison: “state_out.value == state_in.output.value” (contracts/validators/sentinel.ak:499-554, particularly 526-543).

UNCONSTRAINED: WalletFunds input count beyond the common own_ref lookup in owner_recover — no funds-input count check appears; exact return: “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: input lovelace and other asset quantities in owner_recover — no input value is read; exact return: “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: input datum storage form in owner_recover — the supplied datum is matched as “Some(WalletFunds { owner_pkh })”, with no InlineDatum check in owner_recover (contracts/validators/sentinel.ak:109-110, 560-582).

UNCONSTRAINED: tx.reference_inputs in owner_recover — no reference inputs are inspected; exact return: “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: state-input presence in owner_recover — no state input is selected; exact return: “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: state-continuation-output presence in owner_recover — the only output selection is “let ext = external_outputs(tx, own_addr)” (contracts/validators/sentinel.ak:560-582, particularly 571).

UNCONSTRAINED: SpendState.owner_pkh in owner_recover — no SpendState is decoded; exact authorization check: “list.has(tx.extra_signatories, owner_pkh)” uses the WalletFunds-derived parameter (contracts/validators/sentinel.ak:109-110, 560-582).

UNCONSTRAINED: SpendState.last_spend_ms in owner_recover — no state field is read; exact return: “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: SpendState.window_start_ms in owner_recover — no state field is read; exact return: “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: SpendState.window_spend in owner_recover — no state field is read; exact return: “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: SpendState.nonce in owner_recover — no state field or nonce transition is read; exact return: “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: SpendState.frozen in owner_recover — no state flag is read; exact return: “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: PolicyDatum.agent_expiry_ms in owner_recover — no policy or expiry comparison appears; exact return: “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: tx.validity_range in owner_recover — no validity bound is inspected; exact return: “owner_ok && all_to_owner && is_zero(tx.mint)” (contracts/validators/sentinel.ak:560-582).

UNCONSTRAINED: external-output count in owner_recover — outputs are checked with “list.all”, whose empty-list branch is “[] -> True” (contracts/validators/sentinel.ak:560-582, particularly 572; contracts/build/packages/aiken-lang-stdlib/lib/aiken/collection/list.ak:54-58).

UNCONSTRAINED: external-output stake_credential in owner_recover — the destination predicate checks only “o.address.payment_credential” (contracts/validators/sentinel.ak:560-582, particularly 575-577).

UNCONSTRAINED: external-output lovelace and other asset quantities in owner_recover — the output predicate compares “pkh == owner_pkh” without inspecting value (contracts/validators/sentinel.ak:560-582, particularly 572-581).

UNCONSTRAINED: external-output datum in owner_recover — the output predicate compares “pkh == owner_pkh” without inspecting datum (contracts/validators/sentinel.ak:560-582, particularly 572-581).

UNCONSTRAINED: external-output reference_script in owner_recover — the output predicate compares “pkh == owner_pkh” without inspecting reference_script (contracts/validators/sentinel.ak:560-582, particularly 572-581).

UNCONSTRAINED: count, datum, value, and reference_script of outputs at own_addr in owner_recover — those outputs are excluded by “o.address != own_addr”, and no further output check appears (contracts/validators/sentinel.ak:235-237, 560-582).
