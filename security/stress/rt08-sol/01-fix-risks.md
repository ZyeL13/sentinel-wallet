I’ll trace the mint, dispatch, accounting, and recovery paths against both leads, then report concrete transaction shapes and the defences that hold. This is a read-only review.
The first lead has a concrete path: AgentSpend conserves the WalletFunds output’s value but does not constrain its owner field; OwnerRecover then trusts that field. I’m tracing the datum-hash lead separately, including which input’s value each validator run accounts for.
The datum-hash lead exposes a second path: an extra input can dispatch with a resolved datum while the accounting helpers omit it and validate the other inputs. I also found a separate asset gap: AgentSpend preserves the state’s lovelace and STATE token, but does not constrain its other native assets.
The ordinary inline state path holds against the original mixed-redeemer shape: the funds run requires the genuine state input’s redeemer to be AgentSpend. The report will distinguish that defence from the WalletFunds owner takeover and the conditional risks involving datum-hash inputs or extra assets on the state UTXO.
Two findings are proven by code reading. The datum-hash lead exposes a definite accounting mismatch in the source, with concrete transaction shapes below; I classify its end-to-end exploitability as HYPOTHESIS pending evaluation through the compiled PlutusV3 datum-resolution wrapper.

I read all three requested files in full and traced the relevant SDK builders and policy-update code. All reads stayed within the permitted directories. No files were modified, no builds or tests were run, and no transactions were submitted. The blueprint records the supplied spend hash at contracts/plutus.json:78.

All paths below are relative to /home/hatch/workspace/sentinel-wallet/.


FINDING 1 — AgentSpend can transfer WalletFunds recovery authority to the agent
Severity: High
Severity justification: The agent alone can make one permitted payment, change the remaining funds’ recovery owner to itself, and then recover the entire remainder without the policy’s destination, amount, window, or freeze restrictions.

Exact locations:
- contracts/validators/sentinel.ak:97–110, sentinel.spend
- contracts/validators/sentinel.ak:194–203, funds_outputs
- contracts/validators/sentinel.ak:394–403, agent_spend_wallet
- contracts/validators/sentinel.ak:483–492, agent_spend_state
- contracts/validators/sentinel.ak:560–581, owner_recover

This confirms lead (a). The new state-owner authentication does not protect the WalletFunds continuation owner.

Exact code and trace:

1. AgentSpend discards the WalletFunds owner when dispatching:

contracts/validators/sentinel.ak:97–102:

    AgentSpend ->
      when datum is {
        Some(WalletFunds { .. }) ->
          agent_spend_wallet(tx, own_addr, policy_nft_policy, policy_nft_name)
        Some(SpendState { .. }) ->
          agent_spend_state(tx, own_addr, policy_nft_policy, policy_nft_name)

The wallet helper receives neither the input datum’s owner nor the input reference.

2. Any inline WalletFunds datum qualifies as the funds continuation, regardless of its owner:

contracts/validators/sentinel.ak:194–203:

    fn funds_outputs(tx: Transaction, own_addr: Address) -> List<Output> {
      tx.outputs
        |> list.filter(fn(o) {
          o.address == own_addr
            && when as_sentinel_datum(o.datum) is {
              Some(WalletFunds { .. }) -> True
              _ -> False
            }
        })
    }

3. The continuation checks constrain value, but do not constrain that owner:

contracts/validators/sentinel.ak:394–401:

    let fund_ins = funds_inputs_full(tx, own_addr)
    expect [fund_in] = fund_ins
    let fund_outs = funds_outputs(tx, own_addr)
    expect [fund_out] = fund_outs
    let conservation_ok =
      lovelace_of(fund_out.value) == lovelace_of(fund_in.output.value) - spend
    let assets_ok =
      without_lovelace(fund_out.value) == without_lovelace(fund_in.output.value)

The state run repeats the same value checks at lines 483–488. Neither run compares the WalletFunds output’s owner with the input owner or the policy owner.

The newly added owner check concerns the separate SpendState datum:

contracts/validators/sentinel.ak:365–368:

    expect Some(SpendState { owner_pkh: state_owner, frozen: old_frozen, nonce: old_nonce, .. }) =
      as_sentinel_datum(state_in.output.datum)
    // RT-04 FIX: the state's owner must match the policy's owner.
    let state_owner_ok = state_owner == policy.owner_pkh

4. On the next transaction, recovery takes authority directly from the rewritten WalletFunds datum:

contracts/validators/sentinel.ak:107–112:

    OwnerRecover ->
      when datum is {
        Some(WalletFunds { owner_pkh }) ->
          owner_recover(tx, own_addr, owner_pkh)
        _ -> fail
      }

contracts/validators/sentinel.ak:570–581:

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

There is no policy reference, genuine-owner comparison, or state input in this branch.

Reproduction sketch:

Let O be the policy owner, A the authorized agent, and D an allowed destination different from A.

Initial conditions:
- WalletFunds input F: 100,000,000 lovelace, inline WalletFunds { owner_pkh: O }.
- Genuine state input S: 2,000,000 lovelace plus exactly one authentic STATE token; owner O, active, sufficient window allowance, and cooldown satisfied.
- Policy: agent A; max_tx_lovelace = 10,000,000; sufficient remaining window allowance.
- A supplies fees and collateral.

Transaction 1:
- Consume F and S, both with AgentSpend.
- Record AgentSpend for S in tx.redeemers.
- Reference the genuine policy UTXO.
- Pay 5,000,000 lovelace to D.
- Recreate F as 95,000,000 lovelace, preserving all its native assets, but use inline WalletFunds { owner_pkh: A }.
- Recreate S with its authentic STATE token, unchanged owner O, and the correct timestamps, counters, nonce increment, and unfrozen status.
- Mint nothing.
- Only A signs.

Both validator runs pass:
- The State NFT and redeemer lock are satisfied.
- The policy sees a permitted 5,000,000-lovelace payment.
- Funds conservation is exactly 100,000,000 − 5,000,000 = 95,000,000.
- The changed WalletFunds owner is not examined.

Transaction 2:
- Consume the 95,000,000-lovelace continuation with OwnerRecover.
- Only A signs.
- Pay the funds and all their native assets to A; use A’s funds for fees if preserving the full recovery amount.
- Include neither a state input nor a policy reference.
- Mint nothing.

Recovery now interprets A as “owner,” so both owner_ok and all_to_owner pass.

Concrete bad outcome:
- A obtains the remaining 95,000,000 lovelace and all native assets in F.
- Only the initial 5,000,000 payment is reflected in spending-state accounting.
- Freezing the genuine state or revoking the policy after Transaction 1 does not gate this OwnerRecover transaction.

Preconditions:
- Keys: agent key only.
- State: an ordinary correctly initialized inline state and funds UTXO.
- Policy: one positive permitted payment must currently be possible; no unusual policy parameters are required.
- No datum-hash input, forged NFT, owner co-signature, or mixed-redeemer transaction is needed.

Status: PROVEN BY CODE READING.
The decisive combination is the unrestricted WalletFunds output owner at lines 194–201 and 394–401, followed by datum-derived recovery authority at lines 107–110 and 570–581.

Relation to the known findings:
This is new evidence beyond the known informational observation that WalletFunds.owner_pkh is not authenticated. The concrete escalation is that AgentSpend can create an attacker-owned continuation from correctly owned funds, after which OwnerRecover authorizes an unrestricted withdrawal.

The SDK normally constructs the funds continuation with policy.ownerPkh at packages/sdk/src/txbuild.ts:294 and 328–333. That does not constrain an agent submitting arbitrary transactions.


FINDING 2 — Datum-hash inputs can dispatch while their value is omitted from input accounting
Severity: High
Severity justification: If correctly witnessed datum-hash inputs reach the typed spend handler, the agent can consume an additional funds input while all conservation checks account for a different inline input. A related owner-signed admin shape can release the genuine State NFT from a hashed state input.

Exact locations:
- contracts/validators/sentinel.ak:88–102, sentinel.spend
- contracts/validators/sentinel.ak:149–179, as_sentinel_datum
- contracts/validators/sentinel.ak:182–191, funds_inputs_full
- contracts/validators/sentinel.ak:206–215, state_inputs_full
- contracts/validators/sentinel.ak:394–401, agent_spend_wallet
- contracts/validators/sentinel.ak:422–490, agent_spend_state
- contracts/validators/sentinel.ak:508–553, admin_transition

Lead (b): the source-level mismatch is confirmed. End-to-end acceptance requires the compiled-context confirmation described under Status.

Exact code and trace:

1. Dispatch uses the separately supplied, typed datum and obtains only an address from own_ref:

contracts/validators/sentinel.ak:88–102:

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

The AgentSpend helpers are not passed own_ref. They do not establish that their selected fund_in or state_in is the input currently executing.

2. The accounting decoder accepts only inline datums.

contracts/validators/sentinel.ak:151–155:

    fn as_sentinel_datum(d: Datum) -> Option<SentinelDatum> {
      when d is {
        InlineDatum(data) ->
          if data is WalletFunds { owner_pkh }: SentinelDatum {
            Some(WalletFunds { owner_pkh })

The same InlineDatum arm also decodes SpendState at lines 156–173. Its outer fallback is:

contracts/validators/sentinel.ak:177:

    _ -> None

Consequently, a datum hash is omitted even if its correctly typed preimage is supplied elsewhere in the transaction.

3. Funds accounting uses that inline-only decoder:

contracts/validators/sentinel.ak:182–191:

    fn funds_inputs_full(tx: Transaction, own_addr: Address) -> List<Input> {
      tx.inputs
        |> list.filter(fn(i) {
          i.output.address == own_addr
            && when as_sentinel_datum(i.output.datum) is {
              Some(WalletFunds { .. }) -> True
              _ -> False
            }
        })
    }

State accounting has the same restriction:

contracts/validators/sentinel.ak:206–215:

    fn state_inputs_full(tx: Transaction, own_addr: Address) -> List<Input> {
      tx.inputs
        |> list.filter(fn(i) {
          i.output.address == own_addr
            && when as_sentinel_datum(i.output.datum) is {
              Some(SpendState { .. }) -> True
              _ -> False
            }
        })
    }

4. Conservation compares the selected inline input, not the currently executing input:

contracts/validators/sentinel.ak:394–401:

    let fund_ins = funds_inputs_full(tx, own_addr)
    expect [fund_in] = fund_ins
    let fund_outs = funds_outputs(tx, own_addr)
    expect [fund_out] = fund_outs
    let conservation_ok =
      lovelace_of(fund_out.value) == lovelace_of(fund_in.output.value) - spend
    let assets_ok =
      without_lovelace(fund_out.value) == without_lovelace(fund_in.output.value)

The state helper likewise selects its inputs through these helpers at lines 422–428.


Reproduction sketch A — Three script inputs, agent-only unaccounted withdrawal:

Initial conditions:
- F: 100,000,000 lovelace at the Sentinel address, inline WalletFunds { owner_pkh: O }.
- H: 200,000,000 lovelace at the same address, with a datum hash committing to WalletFunds { owner_pkh: O }.
- S: the genuine inline SpendState input, 2,000,000 lovelace plus authentic STATE.
- A valid policy authorizes agent A and a 5,000,000-lovelace payment to D.
- S is active, with sufficient allowance and cooldown satisfied.
- A supplies a 10,000,000-lovelace fee input and separate collateral.

Transaction:
- Consume F, H, and S, all with AgentSpend.
- Supply H’s correct datum preimage.
- Include genuine, consistent Spend redeemer entries for all three inputs.
- Reference the genuine policy UTXO.
- Outputs:
  - 95,000,000 lovelace to an inline WalletFunds continuation, owner still O.
  - 2,000,000 lovelace plus authentic STATE to the correct inline state continuation.
  - 5,000,000 lovelace to D.
  - 209,000,000 lovelace to A.
- Fee: 1,000,000 lovelace.
- Mint nothing.
- Only A signs.

Value balances:
- Inputs: 100M + 200M + 2M + 10M = 312M.
- Outputs: 95M + 2M + 5M + 209M = 311M.
- Fee: 1M.

Handler-level trace:
- On F’s run, funds_inputs_full returns [F].
- On H’s run, dispatch receives WalletFunds, but funds_inputs_full still returns [F]; H’s datum hash is omitted.
- Both wallet runs therefore enforce the same equation: 95M = 100M − 5M.
- On S’s run, funds_inputs_full again returns [F].
- The genuine S passes the NFT, state-owner, nonce, and accounting checks.
- A’s 209M output is excluded from spend_outputs.
- All three runs account for only the 5M payment.

Concrete bad outcome:
- H’s entire 200M is transferred to A outside the cap and window accounting.
- The genuine state advances by only 5M.
- H’s native assets can follow the same route because the funds asset equality compares F, not H.

This does not depend on Finding 1: all WalletFunds owners can remain O.

If no ordinary inline F exists, the agent can first create a sufficiently funded inline WalletFunds input at the address. The reproduction therefore requires an existing hashed target H, but not necessarily an existing inline funds input.


Reproduction sketch B — Owner-signed freeze releases a hashed genuine state’s NFT:

This is the same input-selection error affecting admin_transition, not a separate finding.

Relevant exact code:

contracts/validators/sentinel.ak:519:

    let no_funds_spent = list.is_empty(funds_inputs_full(tx, own_addr))

contracts/validators/sentinel.ak:526–534:

    let state_ins = state_inputs_full(tx, own_addr)
    expect [state_in] = state_ins
    let outs_full = state_outputs_full(tx, own_addr)
    expect [state_out] = outs_full

    // RT-03 FIX: the state UTXO's FULL value (lovelace + all assets,
    // including the State NFT) is conserved — a freeze can no longer
    // shrink or drain it.
    let state_value_ok = state_out.value == state_in.output.value

contracts/validators/sentinel.ak:545–553:

    let fields_ok =
      new_owner == owner_pkh
        && new_last == last_spend_ms
        && new_start == window_start_ms
        && new_spend == window_spend
        && new_nonce == nonce + 1
        && new_frozen == freeze

    no_funds_spent && owner_ok && direction_ok && state_value_ok && fields_ok && is_zero(tx.mint)

Neither the input reference nor NFT identity is passed into admin_transition. Its authority and old datum fields come from the executing input’s datum at lines 508–515, while its value comes from the separately selected inline state input.

Initial conditions:
- Genuine state Hs: 20,000,000 lovelace plus authentic STATE, with a datum hash committing to state datum S.
- S has owner O, nonce 5, and frozen False.
- Decoy Is: 2,000,000 lovelace, no STATE token, at the same address, with inline datum exactly S.
- The owner is tricked into signing one freeze transaction.

Transaction:
- Consume Hs and Is, both with OwnerFreeze.
- Supply Hs’s correct datum witness.
- Output one inline SpendState continuation:
  - 2,000,000 lovelace.
  - No STATE token.
  - Owner and counters preserved from S.
  - Nonce 6; frozen True.
- Pay Hs’s 20,000,000 lovelace and authentic STATE token to A.
- Fund fees separately.
- Mint nothing.
- O signs; A’s signature is unnecessary if no A key input is consumed.

Handler-level trace:
- Both executions receive the same old datum S.
- state_inputs_full returns only [Is], omitting Hs.
- Both executions compare the continuation’s 2M value against Is’s 2M value.
- Both executions accept O’s signature and the same field transition.
- There are no funds inputs.
- No admin check requires the selected input or output to carry STATE.

Concrete bad outcome:
- The genuine NFT leaves the validator.
- The apparent frozen continuation has no authentic STATE.
- The agent receiving the NFT can create a fresh NFT-bearing state with rewritten counters and frozen False, breaking the state-continuity assumption behind the fix.

Important precondition:
This requires the genuine state to be hash-datum locked already. Ordinary SDK setup emits an inline state at packages/sdk/src/txbuild.ts:540–545, and the ordinary inline continuation checks prevent converting that genuine state directly into a hashed continuation. I did not establish this condition for the live wallet.

Preconditions for the finding:
- Sketch A: agent key; an existing correctly typed datum-hash funds input; a usable genuine inline state; a currently permitted positive payment.
- Sketch B: an existing hash-datum genuine state; an inline decoy with matching datum; one owner signature on the freeze.
- Correct datum witnesses are required. These shapes do not assume a witness can disagree with its committed hash.

Status: HYPOTHESIS — needs compiled PlutusV3 context evaluation.
The omission and cross-input accounting are proven by the quoted source. End-to-end confirmation must establish that a correctly witnessed datum-hash input reaches spend as Some(WalletFunds ...) or Some(SpendState ...), while its tx.inputs entry retains the hashed datum representation.

The existing Aiken tests call sentinel.spend directly, as documented at contracts/validators/sentinel.ak:587–590. A direct-handler mock can confirm the accounting behavior, but compiled script-context evaluation is needed to confirm the full datum-hash dispatch path. No such evaluation was run.

This is distinct from the known datum-less/wrong-datum funding issue: the candidate uses a correctly typed, hash-committed datum and concerns successful spending with omitted value, rather than funds merely becoming stranded.


FINDING 3 — AgentSpend can withdraw non-STATE native assets from the state UTXO
Severity: High
Severity justification: If the genuine state UTXO contains other native assets, the agent alone can transfer them to itself during an otherwise valid spend while preserving the authentic State NFT and all ADA accounting.

Exact locations:
- contracts/validators/sentinel.ak:249–262, spend_outputs
- contracts/validators/sentinel.ak:287–290, outputs_ada_only
- contracts/validators/sentinel.ak:371–389, agent_spend_wallet
- contracts/validators/sentinel.ak:425–440 and 479–492, agent_spend_state
- packages/sdk/src/txbuild.ts:334–342, state-output construction

Exact code and trace:

1. State authentication checks the particular STATE asset, not all state assets:

contracts/validators/sentinel.ak:311–313:

    fn has_state_nft(assets: Assets, nft_policy: PolicyId) -> Bool {
      quantity_of(assets, nft_policy, state_nft_name) == 1
    }

The state run applies this to both input and output at lines 428 and 440.

2. Its state-value conservation check compares only lovelace:

contracts/validators/sentinel.ak:485–492:

    let conservation_ok =
      lovelace_of(fund_out.value) == lovelace_of(fund_in.output.value) - spend
    let assets_ok =
      without_lovelace(fund_out.value) == without_lovelace(fund_in.output.value)
    let state_value_ok =
      lovelace_of(state_out.value) == lovelace_of(state_in.output.value)

    agent_ok && expiry_ok && spend_positive && transition_ok && conservation_ok && assets_ok && state_value_ok

assets_ok protects the WalletFunds continuation. It does not compare state_out’s other native assets with state_in’s.

3. Sending those assets to the agent avoids the external ADA-only check:

contracts/validators/sentinel.ak:254–261:

    tx.outputs
      |> list.filter(fn(o) {
        o.address != own_addr
          && when o.address.payment_credential is {
            VerificationKey(pkh) -> pkh != agent
            Script(_) -> True
          }
      })

contracts/validators/sentinel.ak:381–384:

    let ext = spend_outputs(tx, own_addr, policy.agent_pkh)
    let spend = external_spend(ext)
    let dest_ok = destinations_allowed(ext, policy.allowed_destinations)
    let ada_only = outputs_ada_only(ext)

contracts/validators/sentinel.ak:288–290:

    fn outputs_ada_only(outputs: List<Output>) -> Bool {
      list.all(outputs, fn(o) { is_zero(without_lovelace(o.value)) })
    }

An output to A is absent from ext, including when it contains native assets.

Reproduction sketch:

Initial conditions:
- F: 100,000,000 lovelace, ordinary inline WalletFunds owned by O.
- S: 2,000,000 lovelace, one authentic STATE token, and 100 units of valuable token T.
- S is correctly owned by O, active, and otherwise usable.
- Policy permits A to pay 5,000,000 lovelace to D.

Transaction:
- Consume F and S with AgentSpend, with consistent redeemer entries.
- Reference the genuine policy.
- Output:
  - 95,000,000 lovelace to the unchanged WalletFunds owner O.
  - 2,000,000 lovelace plus authentic STATE to the correct state continuation, but omit all 100 T.
  - 5,000,000 lovelace to D.
  - Agent fee change plus all 100 T to A.
- A supplies fees and collateral.
- Only A signs.
- Mint nothing.

Why it passes:
- Both State NFT quantity checks pass.
- State owner and accounting fields remain correct.
- State lovelace is unchanged.
- Funds lovelace and native assets are conserved.
- The only counted external payment is the ADA-only 5M payment to D.
- T’s transfer to A is outside outputs_ada_only’s input list.

Concrete bad outcome:
A receives all 100 T without owner authorization. The same logic applies to every state-held native asset except the specifically checked STATE token.

Preconditions:
- Keys: agent key only.
- State: the actual consumed state UTXO must already contain another valuable native asset.
- Policy: an ordinary positive permitted payment must be possible.
- No datum-hash input or owner-field rewrite is required.

A separate token-bearing UTXO sent to the script address does not add tokens to an existing state UTXO. This finding requires the tokens to be in the actual state input, for example through custom setup or an earlier transaction that attached them.

Status: PROVEN BY CODE READING.
The decisive checks are the lovelace-only state equality at lines 489–490 and the agent-output exclusion at lines 255–259.

Relation to the known findings:
This is not merely the known fact that ADA-only checks occur in the wallet run. The wallet run executes and its ADA-only check succeeds in this reproduction. The logic error is that state-held assets can leave through an agent output while the state’s asset bundle is unconstrained.

The SDK forwards all state assets at packages/sdk/src/txbuild.ts:334–342, but an arbitrary agent-built transaction can omit that forwarding. The admin path does not have this particular gap: its equality at sentinel.ak:534 compares the full Value.


REDEEMER AND DISPATCH TRACE

Script purposes:

- sentinel exposes a spend handler at contracts/validators/sentinel.ak:88. Other purposes reach else and fail at lines 116–118.
- policy_mint exposes a mint handler at contracts/validators/policy_mint.ak:30. Other purposes fail at lines 54–56.
- state_input_redeemer matches only Spend(ref); minting, withdrawals, certificates, voting, proposals, and any other non-Spend purpose take its “_ -> False” arm at sentinel.ak:327–330.

Per-input redeemer dispatch, from sentinel.ak:96–112:

- WalletFunds + AgentSpend: agent_spend_wallet.
- SpendState + AgentSpend: agent_spend_state.
- WalletFunds + OwnerFreeze or OwnerUnfreeze: reaches admin_transition but fails its SpendState datum expectation at lines 508–515.
- SpendState + OwnerFreeze: admin_transition with freeze True.
- SpendState + OwnerUnfreeze: admin_transition with freeze False.
- WalletFunds + OwnerRecover: owner_recover using that datum’s owner.
- SpendState + OwnerRecover: fails at line 111.
- Missing datum: AgentSpend explicitly fails at line 103; admin’s Some(SpendState ...) expectation fails; recovery’s fallback fails.

state_input_redeemer behavior:

contracts/validators/sentinel.ak:323–334:

    expect Some(Pair(_, raw_redeemer)) =
      list.find(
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

- No matching Spend entry: the Some expectation fails.
- Matching Data that fails the SentinelRedeemer cast: the typed expectation fails.
- Matching OwnerFreeze, OwnerUnfreeze, or OwnerRecover: the caller’s “expect AgentSpend” at line 363 fails.
- Multiple matching entries in an artificial context: list.find selects the first; the helper itself does not enforce uniqueness.

The last point is not a demonstrated ledger bypass. The ledger-generated redeemer context cannot provide two independently executable redeemer values for the same spending purpose. A hand-built mock containing duplicate Spend entries or a handler argument inconsistent with tx.redeemers is not sufficient evidence of an accepted transaction.

Call sites:

The only production call to state_input_redeemer is sentinel.ak:363, in agent_spend_wallet. agent_spend_state, admin_transition, and owner_recover never call it.

Consequences:
- It is inaccurate to say that every state-consuming branch explicitly checks this helper.
- A direct state/admin handler mock can omit tx.redeemers and still pass; the production freeze mock does omit it at lines 1388–1394.
- In a ledger transaction, the executing script input still needs its actual redeemer. The missing explicit self-lookup does not independently establish a bypass.

Mixed redeemers:

- Funds AgentSpend + genuine state OwnerFreeze/OwnerUnfreeze: rejected by line 363. With an ordinary inline funds input, admin also rejects through no_funds_spent at line 519.
- Funds AgentSpend + genuine SpendState OwnerRecover: rejected by line 363 and the state input’s recovery dispatch at line 111.
- Funds OwnerRecover + state AgentSpend is not categorically prohibited. It requires the recovery owner signature and the agent signature, and recovery constrains external destinations. This is not a new finding; it falls within the already known branch-specific policy checks.
- A hashed WalletFunds input running AgentSpend still executes the wallet helper. Merely hiding it from no_funds_spent does not revive the original funds-AgentSpend/state-OwnerFreeze shape: line 363 still rejects it.
- A hashed WalletFunds input running OwnerRecover can be absent from no_funds_spent during an admin transaction, but still needs its datum owner’s signature and must satisfy recovery’s external-destination checks.

Additional inputs:

- A third ordinary inline WalletFunds input at the same full address makes the funds list contain two inputs and fails the singleton expectations at lines 395 and 423.
- A third ordinary inline SpendState input at that address fails the singleton state expectations at lines 356/427 or 527.
- Datum-hash inputs escape those counts; that is Finding 2.
- Repeating an ordinary inline state input in a direct mock also produces two matches and fails, as exercised at lines 1321–1332. A real UTXO cannot supply value twice through repeated references in the transaction input set.
- The helpers compare the full Address. Another staking credential creates a different accounting group, but an additional AgentSpend group would need the same unique authentic STATE token. An unrelated admin transition on a separate, non-authentic state does not replace the genuine state’s required AgentSpend execution.


DEFENCES THAT HELD

- Wrong-policy STATE copies do not authenticate an AgentSpend state: has_state_nft uses the validator’s nft_policy parameter, not a policy ID chosen by the input — contracts/validators/sentinel.ak:311–312, 357, 374, 428, 440.

- Quantity two is rejected, not treated as “at least one” — contracts/validators/sentinel.ak:312.

- Dual-mint uniqueness holds at the mint-policy level: seed consumption plus exact equality to one SENTINEL and one STATE excludes additional quantities, names, unrelated minting, or a burn in setup — contracts/validators/policy_mint.ak:33–51.

- A properly initialized inline genuine state cannot lose or move its STATE token during ordinary AgentSpend: both selected state input and continuation need it, and the output helper requires the same full address and an inline SpendState datum — contracts/validators/sentinel.ak:218–225, 355–374, 426–448.

- Ordinary inline freeze/unfreeze preserves the complete selected state Value, including STATE and every other asset, and requires one inline state continuation — contracts/validators/sentinel.ak:526–534. Finding 2 describes the conditional case where the selected input is not the executing hashed input.

- Both admin directions use the same full-value check and preserve owner, counters, and timestamps while incrementing nonce — contracts/validators/sentinel.ak:105–106, 534, 545–553.

- The genuine state owner cannot be changed from O to A through an ordinary inline AgentSpend transition: old_owner must match the policy and new_owner must equal old_owner — contracts/validators/sentinel.ak:467–475.

- Admin does not authenticate against the policy owner, but it requires the current state datum owner’s signature and preserves that owner — contracts/validators/sentinel.ak:508–521, 545–546. This does not independently give the agent control over a correctly initialized inline state.

- OwnerRecover cannot directly consume an ordinary SpendState datum: its dispatch accepts only WalletFunds — contracts/validators/sentinel.ak:107–112.

- Ordinary accounted WalletFunds cannot pay additional fees or inflate agent ADA change without breaking conservation; the state’s ADA is also pinned — contracts/validators/sentinel.ak:398–401, 485–490. Finding 2 concerns inputs omitted from that accounting.

- Mint/burn is forbidden in the wallet AgentSpend, admin, and recovery branches — contracts/validators/sentinel.ak:389, 553, 581. The state AgentSpend branch requires an inline WalletFunds input, whose accepted AgentSpend or OwnerRecover execution supplies that prohibition.

- Reference inputs do not provide spendable transaction value. Collateral return belongs to the failed-script collateral path and cannot accompany successful consumption of the ordinary wallet/state inputs. Neither provides a route around these successful-path conservation equations.

- NoDatum does not provide the same dispatch route as a correctly witnessed datum hash: the handler rejects None in every applicable branch — contracts/validators/sentinel.ak:98–112, 508–515. The known stranded-funding issue is therefore not being re-reported.

- The positive-spend check uses the same output-derived sum in both AgentSpend helpers, not a redeemer-provided amount — contracts/validators/sentinel.ak:264–267, 381–387, 452–455.

- Zero spend is rejected in both helpers; the per-transaction cap is inclusive; legitimate output lovelace quantities cannot create a negative sum, and Aiken Int addition does not overflow — contracts/validators/sentinel.ak:267, 387, 455.

- The normal policy-update builder consumes the policy UTXO, preserves the policy owner in its spread-derived datum, and does not consume the state — packages/cli/src/cli.ts:462–477, 483–492. It is not another state-transition branch and introduces no agent-only route to changing the genuine state owner.


TEST-EVIDENCE LIMITS

The existing stress tests do not cover the owner-continuation takeover, datum-hash input omission, or removal of a non-STATE asset from the genuine state input.

The existing state-owner-change rejection test also drops the State NFT from its output at contracts/validators/sentinel.ak:1359–1362, so that test does not isolate owner immutability after the fix. The source check at line 471 establishes that defence independently.

The highest-confidence new result is Finding 1: it starts from ordinary correctly initialized inline UTXOs and requires only the authorized agent key. Finding 3 is also directly established by the source, conditional on additional assets residing in the actual state UTXO. Finding 2 requires the specified compiled-context datum-hash confirmation before being treated as an end-to-end demonstrated reproduction.
