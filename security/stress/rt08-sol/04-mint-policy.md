I’ll trace the fixed mint policy, the spend validator’s NFT checks, and the setup builder, then check which transaction shapes the code actually permits. I’ll keep the review read-only and within the four allowed directories.
The mint handler requires full list equality to exactly one SENTINEL and one STATE, plus consumption of the parameterized seed input. I found no branch permitting a later mint or burn. I’m now tracing token placement and policy identity through setup and spending; the three named mint tests are in policy_mint.ak, not stress_tests.ak in this checkout.
The second-mint, burn, and cross-policy substitution attempts all fail under the checks I traced. I found one conditional initialization issue: the mint policy never validates output datums, so a crafted owner-signed setup can place the genuine STATE token on a state with a negative spending counter. I’m checking the subsequent transitions and amounts to keep that finding precise.
Review result: one conditional Medium finding involving initialization of the genuine State NFT. I found no logic error permitting a second STATE token, an additional SENTINEL token, or a later burn under the same fixed mint policy.

The finding requires the owner to sign a crafted setup transaction. The unchanged buildSetupTx implementation initializes the counter correctly and does not produce the incorrect state described below.

This was a read-only source review. No files were modified, no tests or fixes were run, and no transactions were submitted. The on-disk blueprint declares the requested spend hash ff2b71e1949c66dc1d51ab8bb32d67bb281c3f9e5be8d41ee0215712 at contracts/plutus.json:78. Source-to-bytecode equivalence was not independently rebuilt.

Finding 1: A crafted setup can initialize the genuine STATE token with negative accounting and permit spending above the window cap — Medium

Severity justification: this corrupts the accounting invariant and permits payments above the configured window limit, but requires the owner’s signature on a crafted setup; it is not an agent-only attack against a correctly initialized wallet.

Exact locations:

- contracts/validators/policy_mint.ak:29–51 — policy_mint.mint: mint authorization does not inspect outputs or initial state.
- contracts/validators/sentinel.ak:429–448 — agent_spend_state: existing and continuing state fields are decoded as integers.
- contracts/validators/sentinel.ak:460–477 — agent_spend_state: the window counter is derived from the existing counter and checked only against an upper limit.
- packages/sdk/src/txbuild.ts:499–507 — buildSetupTx: honest initialization sets windowSpend to zero.

Exact code:

The mint handler’s complete authorization condition is:

    let seed_spent = list.any(
      tx.inputs,
      fn(input) { input.output_reference == seed },
    )

    let minted = flatten(tx.mint)
    let exact_mint =
      minted == [
        (policy_id, sentinel_token_name, 1),
        (policy_id, state_token_name, 1),
      ]

    seed_spent && exact_mint

There is no output-address, output-datum, or initial-accounting condition in this handler.

The relevant subsequent accounting is:

    let rolled = lb >= old_start + policy.window_ms
    let expected_start = if rolled { lb } else { old_start }
    let expected_spend = if rolled { spend } else { old_spend + spend }
    // Cooldown: skipped when the state has never been spent (`last == 0`).
    let cooldown_ok = old_last == 0 || lb >= old_last + policy.cooldown_ms

And:

    let transition_ok =
      old_owner == policy.owner_pkh
        && !old_frozen
        && !new_frozen
        && new_owner == old_owner
        && new_nonce == old_nonce + 1
        && new_last == lb
        && new_start == expected_start
        && new_spend == expected_spend
        && new_spend <= policy.max_window_spending
        && cooldown_ok

Neither old_spend nor new_spend must be nonnegative. The NFT proves possession of the one issued token; the mint policy does not prove that its initial datum contained valid accounting.

Reproduction sketch:

1. Let O be the trusted owner, A the authorized agent, and D an allowed destination distinct from A.

   Use an otherwise valid PolicyDatum:

   - owner_pkh = O
   - agent_pkh = A
   - max_tx_lovelace = 10,000,000
   - max_window_spending = 50,000,000
   - allowed_destinations = [D]
   - allowed_asset_policies = []
   - cooldown_ms = 60,000
   - window_ms = 432,000,000
   - agent_expiry_ms = T + 604,800,000
   - policy_version = 1

   T is the setup time, aligned to a slot boundary.

2. Construct a manual setup transaction consuming a real owner-controlled seed UTXO with enough ADA for the following outputs and fees. Supply normal collateral.

   Derive P from the fixed mint script parameterized by that exact seed OutputReference. Derive the spend address S from the fixed spend script parameterized by P and the SENTINEL name.

   Mint:

       (P, SENTINEL, 1)
       (P, STATE, 1)

   Use the normal Void mint redeemer.

   Create:

   - Policy output at O’s address: sufficient ADA, one P.SENTINEL, and the correct inline PolicyDatum above.
   - State output at S: sufficient ADA, one P.STATE, and this inline SpendState:

         owner_pkh = O
         last_spend_ms = 0
         window_start_ms = T
         window_spend = -100,000,000
         nonce = 0
         frozen = False

   - Funds output at S: 100,000,000 lovelace with inline WalletFunds { owner_pkh: O }.
   - Ordinary owner change.

   O signs this crafted setup. No existing Sentinel input is spent, so the Sentinel spend validator does not validate the newly created state. The mint handler accepts its seed and exact dual mint regardless of the negative datum field.

3. A submits six ordinary agent-spend transactions, each paying 10,000,000 lovelace to D.

   Each transaction:

   - Consumes the current funds input and genuine NFT-bearing state input.
   - Uses AgentSpend on both script inputs.
   - References the genuine Policy UTXO.
   - Recreates the state at S with the same ADA and P.STATE.
   - Recreates wallet funds at S reduced by exactly 10,000,000 lovelace.
   - Increments nonce and updates last_spend_ms correctly.
   - Has an empty mint field.
   - Is signed by A, with A paying fees from separate inputs.

   Use current validity bounds and wait the configured 60-second cooldown between payments. All six transactions fit comfortably within the same five-day window. No backdating is needed.

4. The accepted window counters are:

       After payment 1: -90,000,000
       After payment 2: -80,000,000
       After payment 3: -70,000,000
       After payment 4: -60,000,000
       After payment 5: -50,000,000
       After payment 6: -40,000,000

   Each counter equals old_spend + spend and is below 50,000,000.

Concrete bad outcome:

The wallet pays 60,000,000 lovelace within one window despite a 50,000,000-lovelace window limit. Its remaining funds are 40,000,000 lovelace, while its authenticated state records negative cumulative spending.

The per-transaction cap, destination restriction, cooldown, NFT checks, signatures, and value-conservation checks can all hold.

Preconditions:

- The owner must be tricked into signing the crafted setup transaction containing the negative initial counter.
- The agent subsequently needs only its own key.
- The mint and spend scripts can be the fixed scripts with their normal parameters.
- The counterexample uses the genuine unique STATE token, correct owner identity, correct token placement, and a positive window duration.
- It is not reachable by changing the arguments to the unchanged buildSetupTx: packages/sdk/src/txbuild.ts:499–505 explicitly initializes windowSpend: 0n.
- No path was found to introduce this negative counter into an already correctly initialized inline state through the reviewed ordinary agent/admin transitions.

Status: PROVEN BY CODE READING.

The mint handler accepts the stated setup because contracts/validators/policy_mint.ak:33–51 checks only seed consumption and mint equality. Subsequent acceptance follows from the arithmetic and transition predicates at contracts/validators/sentinel.ak:460–477. Mock or live execution of this reproduction was not performed.

This is an initialization-validation gap. It does not invalidate the one-token supply invariant and does not reproduce the old no-NFT forged-state attack.


Exact-mint and one-shot trace

The exact mint comparison at contracts/validators/policy_mint.ak:44–49 is:

    let minted = flatten(tx.mint)
    let exact_mint =
      minted == [
        (policy_id, sentinel_token_name, 1),
        (policy_id, state_token_name, 1),
      ]

This compares the complete flattened mint field to a two-element list. It does not filter to the current policy, test membership, or check minimum quantities.

Consequences:

- STATE quantity 2 fails.
- SENTINEL quantity 2 fails.
- Missing either asset fails.
- Any additional token name under this policy fails.
- Any additional nonzero mint or burn under another policy fails.
- A negative quantity fails.
- An empty mint fails.

The quantities are exact integer literals equal to 1.

The comparison is order-sensitive, but this does not provide an acceptance bypass. The local Assets implementation flattens its ordered dictionaries by nested foldr calls:

contracts/build/packages/aiken-lang-stdlib/lib/cardano/assets.ak:663–675:

    pub fn flatten(self: Assets) -> List<(PolicyId, AssetName, Int)> {
      dict.foldr(
        self.inner,
        [],
        fn(policy_id, asset_list, value) {
          dict.foldr(
            asset_list,
            value,
            fn(asset_name, quantity, xs) {
              [(policy_id, asset_name, quantity), ..xs]
            },
          )
        },
      )
    }

The dictionary ordering invariant is ascending lexicographic byte order, with unique keys: contracts/build/packages/aiken-lang-stdlib/lib/aiken/collection/dict.ak:6–8. Its foldr preserves that order when prepending entries: dict.ak:1009–1024.

Both names begin with 0x53; SENTINEL next has 0x45, while STATE next has 0x54. The expected SENTINEL-before-STATE order is correct. An unexpected ordering would cause rejection, not allow extra entries to disappear.

The one-shot mechanism is exactly:

contracts/validators/policy_mint.ak:33–36:

    let seed_spent = list.any(
      tx.inputs,
      fn(input) { input.output_reference == seed },
    )

And at line 51:

    seed_spent && exact_mint

The seed is a script parameter, not a redeemer field. OutputReference includes both transaction_id and output_index: contracts/build/packages/aiken-lang-stdlib/lib/cardano/transaction.ak:93–96.

The policy examines normal consumed inputs. A seed supplied only as a reference input does not satisfy it. Supplying a different output from the same transaction also does not satisfy it. A mock can fabricate an Input structure, but a real caller cannot replace the ledger-resolved input context with that mock structure.

After successful setup, a structurally similar new transaction cannot consume the spent seed again. Changing the seed parameter creates another script and policy identity; it does not mint another token under the existing P.

Calling buildSetupTx again with the original seed cannot produce a second successful setup under P. Calling it with a fresh seed derives a new policy ID and spend address.


Negative mints and net-zero movements

There is no burn branch.

The sole mint handler requires positive quantities of exactly 1 for both assets. The fallback at contracts/validators/policy_mint.ak:54–56 fails:

    else(_) {
      fail
    }

A later mint field containing (P, STATE, -1) fails both the exact list requirement and the spent-seed requirement. Burning both issued tokens also fails.

The mint field represents net changes per asset. “Burn one STATE and mint one STATE” under the same asset identity is a net-zero movement, not an additional unit of supply. It can redistribute an existing token only if the inputs controlling it are validly spent. For the ordinary genuine inline state path, the consumed state and continuation both require the token.

The local asset helpers also combine quantities and remove zero results rather than retaining separate gross issuance/destruction entries: contracts/build/packages/aiken-lang-stdlib/lib/cardano/assets.ak:573–605.

Accordingly, I found no burn route that removes the authentic STATE and then makes a no-NFT forged state usable. A crafted setup can strand the token at an unsuitable output, but that is different from an accepted negative mint.


Minting while spending Sentinel inputs

The spend validator does not have a direct is_zero(tx.mint) check in every helper.

The actual placement is:

- agent_spend_wallet: contracts/validators/sentinel.ak:389, included in its final result at line 403.
- admin_transition: contracts/validators/sentinel.ak:553.
- owner_recover: contracts/validators/sentinel.ak:581.
- agent_spend_state: no direct mint check in its final result at line 492.

For the ordinary inline agent-spend transaction, the state helper requires exactly one WalletFunds input at the same full address at lines 421–423. That input also executes the spend validator. Its AgentSpend path applies the empty-mint check; OwnerRecover also rejects nonempty mint, and the admin branches require a SpendState datum.

Thus the absence of a duplicate mint check inside agent_spend_state does not independently establish a mint bypass for that transaction shape. I have not re-reported the already known division of checks between the wallet and state runs.

A mint redeemer also does not substitute for a spending redeemer. Consuming an existing script output still requires its own spending authorization. Invoking this mint script itself for another purpose reaches its failing fallback.


Setup structure and manually altered outputs

The normal builder derives the mint policy from the supplied seed at packages/sdk/src/txbuild.ts:486–490, then derives the spend address from that returned policy ID at lines 491–495.

It constructs:

- Two +1 mint entries, with the mint script and Void redeemer attached: lines 522–529.
- Owner required signer: line 531.
- Policy output at input.ownerAddress, with SENTINEL and inline PolicyDatum: lines 535–539.
- State output at sentinelAddress, with STATE and inline SpendState: lines 541–545.

Both NFT-bearing outputs default to 2,000,000 lovelace: lines 60–61 and 496–497.

The mint policy does not enforce those output arrangements.

Tokens swapped:

A manual dual mint can send STATE to the owner and SENTINEL to a script output carrying SpendState. The mint handler accepts that allocation.

That SENTINEL-bearing state cannot authorize an ordinary agent spend: has_state_nft specifically looks up STATE. OwnerFreeze/OwnerUnfreeze can nevertheless accept such a state-shaped input if its datum owner signs and the transition preserves the complete value. Admin does not call has_state_nft.

That is a concrete qualification to “every state input/output requires STATE.” It does not let the SENTINEL-bearing state authorize wallet payments, because the wallet AgentSpend path still requires the genuine STATE token.

Wrong initial owner:

A STATE-bearing initial state whose owner differs from the authenticated policy owner fails agent spending at contracts/validators/sentinel.ak:368 and 468.

Admin authority still comes from that state datum, and admin preserves the owner at lines 521 and 546. This does not repair the owner mismatch or give the incorrect state authority over ordinary agent spending. I have not re-reported the known datum-owner issue.

Two initial state outputs, only one with STATE:

The mint handler permits both outputs to be created. Later ordinary agent spending can select the genuine NFT-bearing input and leave the other output untouched. Selecting the no-NFT input fails authentication.

Creating two inline SpendState continuation outputs at the same address in an agent transaction fails the singleton output checks at lines 372–374 and 438–440. The additional no-NFT output does not become a second authenticated accounting state.

Malformed datum on the unique token:

Issuance still succeeds because the mint policy does not decode outputs. The unique token alone does not make a malformed datum a usable state. This reinforces the initialization boundary behind Finding 1; it is not evidence of duplicate issuance.


Policy identity and deployment paths

The mint script has one parameter:

    validator policy_mint(seed: OutputReference)

contracts/validators/policy_mint.ak:29.

The spend script has two parameters:

    validator sentinel(policy_nft_policy: PolicyId, policy_nft_name: ByteArray)

contracts/validators/sentinel.ak:87.

policyMintScript constructs the seed parameter, applies it, and hashes that same resulting script:

packages/sdk/src/txbuild.ts:130–133:

    const seed = mConStr0([seedTxHash, seedTxIndex]);
    const scriptCbor = applyParamsToScript(blueprint.mintCbor, [seed], "Mesh");
    const policyId = resolveScriptHash(scriptCbor, "V3");
    return { scriptCbor, policyId };

buildSetupTx uses this returned policyId for the spend-script parameter, both mint entries, and both NFT output units: lines 491–509 and 523–527. It does not use the placeholder config.policyNft.policyId for the new wallet identity.

The CLI passes the owner-selected seed to this builder and saves the returned policyId and sentinelAddress: packages/cli/src/cli.ts:239–278 and 303–308.

The agent example follows the same returned values: packages/agent-langchain/src/run.ts:134–157.

The SDK setup test checks the returned address against sentinelScript(blueprint, policyId, SENTINEL_TOKEN_NAME_HEX), and checks that it differs from the placeholder-policy address: packages/sdk/test/txbuild.test.ts:397–424.

The source documents different Mesh/Aiken encodings producing different policy IDs for the same decoded seed at packages/sdk/src/txbuild.ts:114–120. The SDK consistently uses the ID derived from the script it supplies. Those different IDs are not interchangeable in the spend validator.

The SDK exposes assetNameHex as an input rather than enforcing the SENTINEL constant there. Supplying an empty, differently cased, prefixed, or STATE name to the unchanged setup builder does not relax the on-chain mint policy: its requested mint no longer equals the fixed SENTINEL/STATE pair, so setup fails.


Defences that held

- Exact complete mint equality: extra names, quantities, policies, and nonzero burns fail — contracts/validators/policy_mint.ak:44–49.
- Exact +1 quantities: neither token uses a minimum-quantity or nonzero test — contracts/validators/policy_mint.ak:47–48.
- One-shot consumption: the complete parameterized seed OutputReference must occur in normal inputs — contracts/validators/policy_mint.ak:29,33–36,51.
- No alternate handler permits burning or spending through the mint script — contracts/validators/policy_mint.ak:54–56.
- Token names are fixed byte strings, with no prefix, substring, or case-folding comparison — contracts/validators/policy_mint.ak:20,27; contracts/validators/sentinel.ak:308–312.
- STATE authentication uses an exact policy-and-name lookup with quantity equal to 1 — contracts/validators/sentinel.ak:311–312.
- All four has_state_nft calls receive the nft_policy passed from the baked spend parameter, not a datum-selected policy ID — contracts/validators/sentinel.ak:87–102,357,374,428,440.
- Policy references require exactly one matching NFT-bearing reference, inline PolicyDatum, and version 1 — contracts/validators/sentinel.ak:134–141.
- Ordinary inline agent state continuations require STATE at the same full address — contracts/validators/sentinel.ak:218–225,372–374,438–440.
- The wallet AgentSpend run requires the selected state input’s redeemer to be AgentSpend — contracts/validators/sentinel.ak:363.
- Admin transitions preserve the entire state value and prohibit wallet-funds inputs at that address — contracts/validators/sentinel.ak:519,534,553.
- The normal setup builder initializes the spending counter to zero and routes both tokens consistently — packages/sdk/src/txbuild.ts:499–509,535–545.


Test evidence and limits

The requested mint_happy_path, mint_missing_state_token, and mint_missing_sentinel_token tests are in contracts/validators/policy_mint.ak:79–110. They are absent from the 585-line security/stress/stress_tests.ak in this checkout.

The three tests construct the expected dual mint, SENTINEL-only mint, and STATE-only mint respectively. Their source matches the intended all-or-nothing behavior; they were not executed during this review.

Several other mint rejection tests do not isolate their named condition after the dual-mint change:

- mint_without_seed_spent omits STATE as well as the seed — policy_mint.ak:113–121.
- mint_quantity_two supplies two SENTINEL but no STATE — policy_mint.ak:124–132.
- mint_extra_asset supplies SENTINEL plus the unrelated asset but no STATE — policy_mint.ak:144–153.

Those tests can reject because STATE is missing even if their separately named condition regresses. This is a limitation of their evidence, not a demonstrated production mint-policy logic error.

The stress file explicitly distinguishes mock NFT possession from ledger-enforced uniqueness at security/stress/stress_tests.ak:23–33. Its no-NFT planted-state rejection supports the authentication check; the one-shot supply conclusion rests on the mint handler and ledger input/value rules.
