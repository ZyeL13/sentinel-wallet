I’ll trace the builders, their SDK dependencies, and the CLI submit path against the validator, then report concrete new logic errors and the checks that hold. I’ll use file reads only within the allowed repository paths.
The state lookup selects the last decodable SpendState without checking for the STATE NFT. I’m tracing whether that can make a freeze confirm against a phantom state while the genuine state remains active. I’m also checking whether owner fee selection can consume the Policy NFT UTXO.
The validator permits an admin transition on a SpendState without the NFT, so freezing the selected phantom state can succeed while leaving the genuine state active. I also found that recovery includes every decodable WalletFunds UTXO, including deposits owned by another key. I’m checking the remaining output-size and submit cases against the prior reports before finalizing the findings.
The state arithmetic matches the validator, including slot-start timestamps and window rollover. The fixed builders also forward the state NFT and other assets. The remaining findings concern input selection, owner recovery availability, fixed ADA amounts for growing datums, and reporting; I’m marking the cases that need a mock as hypotheses.
I found 14 new builder/CLI issues: one High, seven Medium, and six Low. Four are marked HYPOTHESIS because confirming them requires checking Mesh’s completed transaction bytes or output-size calculations. The others follow directly from the reviewed code.

The most serious issue is a confirmed freeze of a phantom SpendState while the genuine NFT-bearing state remains active. This does not reopen the forged-state spending bypass: the agent would continue spending against the untouched genuine state.

All locations below are relative to /home/hatch/workspace/sentinel-wallet/. Verification was by file reading only.

Finding 1: Freeze can confirm against a phantom state while the genuine wallet remains active — High

Severity justification: The CLI can report a confirmed emergency freeze while the genuine state still authorizes agent withdrawals.

Exact location:
packages/cli/src/tx.ts:126, findSentinelUtxos
packages/sdk/src/txbuild.ts:360, buildFreezeTx
packages/cli/src/cli.ts:577, cmdFreeze
Reference: contracts/validators/sentinel.ak:499, admin_transition

Exact code:
The reader overwrites its selection for every decodable SpendState:

  packages/cli/src/tx.ts:142: “stateUtxo = utxo;”
  packages/cli/src/tx.ts:143: “state = decoded.state;”

There is no STATE-unit or quantity check.

The builder consumes that selected input:

  packages/sdk/src/txbuild.ts:390: “.txIn(...utxoToInput(input.stateUtxo))”

It preserves its value and sets:

  packages/sdk/src/txbuild.ts:372: “frozen: kind === "freeze",”
  packages/sdk/src/txbuild.ts:373: “nonce: state.nonce + 1,”

The admin validator requires one state input, the owner signature, preserved value, and the specified field transition. It does not authenticate the input with has_state_nft:

  contracts/validators/sentinel.ak:527: “expect [state_in] = state_ins”
  contracts/validators/sentinel.ak:534: “let state_value_ok = state_out.value == state_in.output.value”

After transaction confirmation, the CLI emits:

  packages/cli/src/cli.ts:579: “kind: kind === "freeze" ? "wallet_frozen" : "wallet_unfrozen",”

Reproduction sketch:
1. The genuine state G contains 2,000,000 lovelace, one STATE NFT, owner O, nonce 7, and frozen=false. Genuine WalletFunds contain 100,000,000 lovelace.
2. Another party creates P at the same script address with 2,000,000 lovelace and a valid SpendState datum naming O, nonce 0, frozen=false, but no STATE NFT.
3. The provider returns P after G. findSentinelUtxos selects P.
4. O runs freeze. The builder consumes P and creates P′ with nonce 1 and frozen=true.
5. That transaction satisfies admin_transition: P has the correct owner signature, its entire value is preserved, and no funds input is consumed.
6. The CLI reports confirmation and records wallet_frozen. G remains unspent and frozen=false.
7. An agent using G explicitly through the SDK can still make otherwise authorized spends from the 100,000,000 lovelace.

Preconditions:
A phantom state naming the real owner exists and wins the reader’s provider-order selection. The owner signs the freeze, with ordinary fee inputs available.

Status: PROVEN BY CODE READING. The selection, accepted admin transition, and unconditional confirmed-freeze event are all explicit. The new outcome is a successful freeze of the wrong state, beyond RT-05-04’s previously identified phantom-state visibility.


Finding 2: A foreign-owned WalletFunds deposit blocks recovery of legitimate funds — Medium

Severity justification: A small public deposit can make the CLI’s complete recovery fail while genuine funds remain at the script.

Exact location:
packages/cli/src/tx.ts:140, findSentinelUtxos
packages/cli/src/cli.ts:604, cmdRecover
packages/sdk/src/txbuild.ts:438, buildRecoverTx
Reference: contracts/validators/sentinel.ak:560, owner_recover

Exact code:
All decoded WalletFunds inputs are included without checking their owner:

  packages/cli/src/tx.ts:140: “if (decoded.kind === "WalletFunds") walletUtxos.push(utxo);”

Recovery constructs one owner datum for every input:

  packages/sdk/src/txbuild.ts:438: “const walletDatum = encodeSentinelDatum({ kind: "WalletFunds", ownerPkh: policy.ownerPkh });”
  packages/sdk/src/txbuild.ts:439: “for (const utxo of input.walletUtxos) {”
  packages/sdk/src/txbuild.ts:445: “.txInDatumValue(walletDatum, "Mesh")”

It requests only the policy owner’s signature and sends the recovery output to that owner.

The validator instead obtains recovery authority separately from each consumed input’s actual datum:

  contracts/validators/sentinel.ak:109: “Some(WalletFunds { owner_pkh })”
  contracts/validators/sentinel.ak:110: “owner_recover(tx, own_addr, owner_pkh)”
  contracts/validators/sentinel.ak:570: “let owner_ok = list.has(tx.extra_signatories, owner_pkh)”

Reproduction sketch:
1. The script holds a genuine 100,000,000-lovelace WalletFunds UTXO owned by O.
2. A different party A deposits 2,000,000 lovelace with a valid WalletFunds datum whose owner_pkh is A.
3. O runs recover. The reader includes both inputs, and the builder claims a 102,000,000-lovelace recovery to O.
4. For A’s input, the supplied datum naming O disagrees with the actual inline datum. Mesh can reject this during completion.
5. Even if completion did not reject the disagreement, the actual recovery validator for A’s input requires A’s signature and owner-only destinations matching A. This transaction cannot pass.
6. Repeating the CLI command selects the same incompatible input set. O must construct a recovery that excludes A’s deposit.

Preconditions:
Anyone can create an output at the public script address. The genuine policy and state can remain completely correct.

Status: PROVEN BY CODE READING. This uses a correctly shaped WalletFunds datum, rather than the already reported missing-datum or wrong-kind funding cases.


Finding 3: Owner coin selection can consume another wallet’s Policy NFT and erase its policy datum — Medium

Severity justification: An ordinary owner transaction can disable another wallet’s SDK/CLI operations by turning its Policy NFT into datum-less change.

Exact location:
packages/cli/src/cli.ts:480, cmdPolicyUpdate
packages/sdk/src/txbuild.ts:397, buildFreezeTx
packages/sdk/src/txbuild.ts:451, buildRecoverTx
packages/sdk/src/txbuild.ts:532, buildSetupTx

Exact code:
Policy update supplies the owner’s complete UTXO set for additional inputs:

  packages/cli/src/cli.ts:480: “const ownerUtxos = await fetchUtxos(provider, owner.address);”
  packages/cli/src/cli.ts:491: “.selectUtxosFrom(ownerUtxos)”
  packages/cli/src/cli.ts:492: “.changeAddress(owner.address);”

It explicitly recreates only the policy being updated, at lines 485–489.

The other owner builders likewise pass unfiltered ownerUtxos to selectUtxosFrom. No builder protects Policy-NFT-bearing UTXOs belonging to other wallets at that owner address. The transaction builder’s own module comment explains that automatic change cannot carry a datum, at txbuild.ts:19–20.

Reproduction sketch:
1. O owns wallets A and B, with distinct policy IDs.
2. O’s payment address holds only:
   - P_A: 2,000,000 lovelace, A’s SENTINEL NFT, and A’s inline policy datum.
   - P_B: 2,000,000 lovelace, B’s SENTINEL NFT, and B’s inline policy datum.
3. O updates or revokes A. P_A is explicitly consumed and recreated with its full 2,000,000 lovelace.
4. Additional ADA is needed for the fee. P_B is the remaining selection candidate.
5. If Mesh selects P_B, B’s NFT returns through ordinary owner change, approximately 1.8 million lovelace plus the NFT, without B’s inline policy datum.
6. Wallet B’s next findPolicyUtxo call fails with “policy NFT UTXO has no inline datum — cannot read policy.”

Preconditions:
Several Sentinel wallets share one owner address, and ordinary ADA UTXOs are insufficient or the selection chooses a policy-bearing UTXO.

Status: HYPOTHESIS — needs a mock completion and inspection of regular inputs and change outputs using Mesh 1.9.2. The unprotected selection pool is proven; the remaining confirmation is Mesh’s selection and datum behavior for this concrete UTXO set.


Finding 4: Emergency freeze and recovery require a readable Policy UTXO although their validators do not — Medium

Severity justification: Loss of the policy datum can prevent the owner from using the CLI’s recovery escape path for otherwise recoverable funds.

Exact location:
packages/cli/src/cli.ts:541, cmdFreeze
packages/cli/src/cli.ts:595, cmdRecover
packages/cli/src/tx.ts:85, findPolicyUtxo

Exact code:
Both commands require a successful policy lookup before building:

  packages/cli/src/cli.ts:541: “const { policy } = await findPolicyUtxo(provider, config);”
  packages/cli/src/cli.ts:595: “const { policy } = await findPolicyUtxo(provider, config);”

The lookup rejects a missing datum:

  packages/cli/src/tx.ts:92: “if (!cbor) throw new Error("policy NFT UTXO has no inline datum — cannot read policy");”

The validator deliberately takes freeze authority from the state datum, at sentinel.ak:505–521. Recovery takes authority from each WalletFunds datum, at sentinel.ak:560–581. Neither operation needs a policy reference input.

Reproduction sketch:
1. Genuine WalletFunds contain 100,000,000 lovelace owned by O, and the genuine state remains available.
2. An owner key transaction spends the Policy UTXO and returns its SENTINEL NFT without an inline datum. This can happen through ordinary wallet coin selection; finding 3 describes a possible built-in trigger.
3. O retains the owner key, valid funds datums, and valid state datum.
4. Both sentinel recover and sentinel freeze abort at findPolicyUtxo before their builders run.
5. A transaction built directly from the funds/state owner data could satisfy the relevant validator, but the CLI cannot reach that path. Even policy update cannot repair the datum through its normal command because it also first decodes the old policy.

Preconditions:
The policy is persistently missing or unreadable on-chain. This reproduction does not depend on an empty or stale provider response.

Status: PROVEN BY CODE READING. The unnecessary dependency exists independently of whether finding 3’s automatic trigger is confirmed.


Finding 5: A low-ADA setup can create a genuine state that cannot accept its first spend — Medium

Severity justification: A setup accepted at the initial datum size can leave the wallet unable to make an agent spend, with no permitted state top-up transition.

Exact location:
packages/sdk/src/txbuild.ts:497, buildSetupTx
packages/sdk/src/txbuild.ts:338, buildAgentSpendTx
packages/sdk/src/validate.ts:30, computeNextState
Reference: contracts/validators/sentinel.ak:489 and :534

Exact code:
Setup accepts a caller-supplied state amount:

  packages/sdk/src/txbuild.ts:497: “const stateUtxoLovelace = input.stateUtxoLovelace ?? STATE_UTXO_LOVELACE;”

The initial state contains:

  packages/sdk/src/txbuild.ts:501: “lastSpendMs: 0,”
  packages/sdk/src/txbuild.ts:503: “windowSpend: 0n,”

The first spend replaces these small integers with a POSIX timestamp and a positive spend amount. The recreated state is pinned to its original ADA amount:

  packages/sdk/src/txbuild.ts:339: “{ unit: "lovelace", quantity: lovelaceOf(refs.stateUtxo).toString() },”

The validator requires exactly equal state lovelace on an agent spend and exactly equal complete value on an admin transition.

Reproduction sketch:
1. Call buildSetupTx with stateUtxoLovelace=1,300,000n, a normal 28-byte owner hash, and the STATE NFT.
2. Under 4,310 lovelace/byte parameters, the initial output is expected to require approximately 1.27 million lovelace.
3. Fund the wallet with 10,000,000 lovelace and attempt its first 1,000,000-lovelace spend.
4. lastSpendMs changes from a one-byte zero to a nine-byte contemporary timestamp; windowSpend changes from zero to a five-byte integer. The datum grows by approximately 12 bytes, increasing the minimum by approximately 51,720 lovelace.
5. The state output is expected to need approximately 1.32–1.33 million lovelace, but the builder still outputs 1,300,000.
6. Increasing that output’s ADA would violate the state conservation rule. Freeze/unfreeze cannot top it up either, and OwnerRecover cannot consume SpendState.

Preconditions:
The SDK caller overrides the safe default with an amount sufficient for the initial state but insufficient for its larger continuation datum.

Status: HYPOTHESIS — needs a mock serialization/minimum-output calculation with the active protocol parameters to confirm the exact 1,300,000-lovelace example. The datum growth and inability to increase state ADA are proven by the code. The default 2,000,000-lovelace state is not implicated by this sketch.


Finding 6: Policy updates preserve the old ADA amount even when the new policy datum becomes much larger — Medium

Severity justification: A valid expansion of the allow-list can make policy updates unbuildable despite sufficient owner funds for the larger output.

Exact location:
packages/cli/src/cli.ts:468, cmdPolicyUpdate
packages/cli/src/cli.ts:485, policy continuation output
packages/sdk/src/txbuild.ts:496, buildSetupTx

Exact code:
The destination list can grow without a size-related limit:

  packages/cli/src/cli.ts:470: “? flag(args, "--destinations")!.split(",").filter(Boolean).map((d) => parseHexArg(d.trim(), "--destinations entry"))”

The output retains the old lovelace amount:

  packages/cli/src/cli.ts:486: “{ unit: "lovelace", quantity: lovelaceOf(policyUtxo).toString() },”
  packages/cli/src/cli.ts:489: “.txOutInlineDatumValue(encodePolicyDatum(next), "Mesh")”

Setup similarly defaults the policy output to the fixed POLICY_UTXO_LOVELACE amount.

Reproduction sketch:
1. Start with the normal 2,000,000-lovelace Policy UTXO containing one allowed destination.
2. Update it to contain 20 distinct, valid 28-byte destination hashes. All numeric policy checks pass.
3. The additional 19 encoded hashes add approximately 570 datum bytes.
4. At 4,310 lovelace/byte, those additional bytes alone add approximately 2,456,700 lovelace to the required minimum.
5. The builder still requests an output containing only 2,000,000 lovelace, even if the owner has ample ADA available.
6. The update cannot be ledger-valid with that fixed output value. The same size problem applies to initial setup with a sufficiently long destination list.

Preconditions:
A legitimate owner expands the policy datum beyond what its original ADA amount can support.

Status: HYPOTHESIS — needs a mock completion to confirm the exact Mesh rejection and minimum output value. The fixed-value output and unrestricted datum growth are explicit. This concerns Policy outputs, beyond the previously reported WalletFunds-change floor.


Finding 7: The CLI recovery path cannot recover a sufficiently fragmented wallet — Medium

Severity justification: Recovery attempts every funds input in one transaction, so a valid wallet can grow beyond the CLI’s ability to recover any portion of it.

Exact location:
packages/cli/src/cli.ts:596 and :609, cmdRecover
packages/sdk/src/txbuild.ts:439, buildRecoverTx

Exact code:
The CLI takes the entire classified list:

  packages/cli/src/cli.ts:596: “const { walletUtxos } = await findSentinelUtxos(provider, config);”
  packages/cli/src/cli.ts:609: “walletUtxos,”

The builder consumes every element:

  packages/sdk/src/txbuild.ts:439: “for (const utxo of input.walletUtxos) {”
  packages/sdk/src/txbuild.ts:442: “.txIn(...utxoToInput(utxo))”

There is no batch selection, partial-recovery CLI parameter, or retry with fewer inputs.

Reproduction sketch:
1. A wallet accumulates 1,000 valid, owner-O WalletFunds UTXOs, each containing 2,000,000 lovelace.
2. The total recoverable balance is 2,000,000,000 lovelace.
3. O runs recover with sufficient separate fee funds.
4. The builder attempts 1,000 script inputs in one transaction. The input references alone require roughly 36,000 bytes, already exceeding a 16,384-byte transaction limit before scripts, redeemers, outputs, or witnesses.
5. Repeating the command repeats the same oversized selection. The SDK can recover a caller-selected subset, but the CLI exposes no such route.

Preconditions:
A sufficiently large number of ordinary funding outputs accumulates at the script address.

Status: PROVEN BY CODE READING, using the transaction-size bound. The failure is structural; its precise build-time error does not affect the outcome.


Finding 8: Historical confirmation can be mistaken for a successful new freeze after that freeze was reversed — Medium

Severity justification: Under an identical stale rebuild, the CLI can report a new freeze as confirmed while the current genuine state is unfrozen.

Exact location:
packages/sdk/src/txbuild.ts:388–407, buildFreezeTx
packages/cli/src/tx.ts:229, previewAndSubmit
packages/cli/src/cli.ts:577, cmdFreeze

Exact code:
The freeze builder sets no explicit validity bound or operation-specific field beyond the selected input/state transition.

On any signing or submission error, previewAndSubmit accepts confirmation of the locally calculated hash:

  packages/cli/src/tx.ts:234: “const landed = await waitForConfirmation(provider, hash, 60_000);”
  packages/cli/src/tx.ts:249: “submitted = hash;”

It subsequently confirms that hash again and returns confirmed=true. cmdFreeze then records wallet_frozen without checking the current genuine state.

Reproduction sketch:
1. Freeze F confirms, creating frozen state S1.
2. Unfreeze U subsequently confirms, creating active state S2.
3. A fresh freeze command receives the pre-F state and owner-fee snapshots from a stale provider.
4. With unchanged protocol parameters and deterministic completion, it reconstructs the original F body and hash.
5. Submission rejects the already-spent inputs.
6. The catch path finds historical F on-chain and treats that as success.
7. The CLI records a confirmed freeze, although S2 remains active and no new freeze consumed it.

Preconditions:
The stale reads reproduce the original input selection and body bytes, and historical transaction lookup can see F.

Status: HYPOTHESIS — needs a mock covering freeze, unfreeze, stale reads, and repeated completion to verify identical body bytes under Mesh’s defaults. The confirmation path demonstrably checks historical transaction existence without checking whether the requested current state was established. This is a false-success outcome after a reversed historical operation.


Finding 9: The SDK checks the supplied recipient hash instead of authenticating the actual output address — Low

Severity justification: A caller can pass SDK policy inspection for an output whose real destination the validator forbids; the live transaction is subsequently rejected.

Exact location:
packages/sdk/src/txbuild.ts:225, toExternalPayment
packages/sdk/src/txbuild.ts:319, buildAgentSpendTx
packages/sdk/src/validate.ts:101, inspectAgentSpend

Exact code:
Inspection receives caller-supplied metadata:

  packages/sdk/src/txbuild.ts:227: “recipientPkh: p.recipientPkh,”

The allow-list check uses that metadata:

  packages/sdk/src/validate.ts:102: “if (!policy.allowedDestinations.includes(p.recipientPkh)) {”

Output construction separately uses:

  packages/sdk/src/txbuild.ts:324: “builder.txOut(payment.address, amount);”

No SDK check binds recipientPkh to payment.address.

Reproduction sketch:
1. Policy permits destination hash D and a 1,000,000-lovelace payment.
2. Supply payment.address as a valid address controlled by unlisted B, but payment.recipientPkh=D.
3. Supply genuine state, policy, funds, and fee references.
4. SDK inspection accepts the destination.
5. The builder requests a payment to B. The validator inspects B’s actual payment credential and rejects it, normally through the live build evaluator.

Preconditions:
A direct SDK caller supplies ResolvedPayment. The normal CLI derives the hash from the actual address and avoids this particular mismatch.

Status: PROVEN BY CODE READING. This is an SDK enforcement discrepancy, not a demonstrated on-chain allow-list bypass.


Finding 10: A payment to an explicitly allowed agent address is counted differently by the SDK and validator — Low

Severity justification: A policy accepted by the CLI can authorize a destination that the builder cannot pay successfully.

Exact location:
packages/sdk/src/validate.ts:20, spendOf
packages/sdk/src/txbuild.ts:280, buildAgentSpendTx
Reference: contracts/validators/sentinel.ak:249, spend_outputs

Exact code:
The SDK counts every requested payment:

  packages/sdk/src/validate.ts:21: “return payments.reduce((acc, p) => acc + p.lovelace, 0n);”

It subtracts that total from funds:

  packages/sdk/src/txbuild.ts:280: “const changeLovelace = walletLovelace - totalSpend;”

The validator excludes every output to the agent payment credential:

  contracts/validators/sentinel.ak:258: “VerificationKey(pkh) -> pkh != agent”

validatePolicyDatum checks destination hash formatting but does not reject the agent hash as a destination.

Reproduction sketch:
1. Owner O creates a valid policy listing agent A’s hash as an allowed destination. O and A are distinct keys.
2. Funds contain 10,000,000 lovelace.
3. A requests 1,000,000 lovelace to A’s own address.
4. SDK inspection accepts and calculates totalSpend=1,000,000, next windowSpend=1,000,000, and funds change=9,000,000.
5. The validator calculates spend=0 because the payment goes to A.
6. The positive-spend check fails; conservation also expects 10,000,000 rather than 9,000,000 in funds change.

Preconditions:
The owner includes the agent among allowed destinations. This can be expressed through the ordinary CLI.

Status: PROVEN BY CODE READING. The same discrepancy breaks mixed payment batches containing both agent and non-agent payments.


Finding 11: Non-empty allowedAssetPolicies permits SDK inspection of token payments that v1 always rejects — Low

Severity justification: The SDK interprets a reserved policy field as implemented token-payment permission.

Exact location:
packages/sdk/src/validate.ts:106, inspectAgentSpend
packages/sdk/src/datum.ts:198, validatePolicyDatum
packages/sdk/src/txbuild.ts:322, buildAgentSpendTx
Reference: contracts/validators/sentinel.ak:287, outputs_ada_only

Exact code:
The SDK permits an asset when its policy is listed:

  packages/sdk/src/validate.ts:107: “if (!policy.allowedAssetPolicies.includes(a.policyId)) {”

validatePolicyDatum does not require allowedAssetPolicies to be empty for policyVersion=1.

The builder includes payment assets:

  packages/sdk/src/txbuild.ts:322: “...(payment.assets ?? []),”

The validator unconditionally requires:

  contracts/validators/sentinel.ak:289: “list.all(outputs, fn(o) { is_zero(without_lovelace(o.value)) })”

Reproduction sketch:
1. Through the SDK, create an actual v1 policy with allowedAssetPolicies=[P]. Its validation otherwise succeeds.
2. The agent has a fee UTXO containing one P.TOK token, plus adequate ADA and separate collateral.
3. Request an allowed destination payment of 1,000,000 lovelace plus one P.TOK.
4. Inspection accepts the listed policy and positive quantity.
5. The completed transaction’s external token output violates outputs_ada_only and fails evaluation.

Preconditions:
A direct SDK user creates a non-empty allowedAssetPolicies policy. CLI creation uses an empty list.

Status: PROVEN BY CODE READING. This does not demonstrate token extraction from WalletFunds; the builder separately returns those assets to funds change.


Finding 12: CLI spending stops ten minutes before expiry, making short grants unusable — Low

Severity justification: An unexpired agent can be refused every CLI spend because the CLI chooses a validity upper bound beyond the grant.

Exact location:
packages/cli/src/cli.ts:390, cmdAgentSpend
packages/sdk/src/validate.ts:82, inspectAgentSpend
packages/sdk/src/time.ts:26, intervalEntirelyBefore

Exact code:
The CLI always chooses:

  packages/cli/src/cli.ts:410: “validityLowerMs: nowMs,”
  packages/cli/src/cli.ts:411: “validityUpperMs: nowMs + 600_000,”

Inspection requires:

  packages/sdk/src/time.ts:32: “return validityUpperMs <= expiryMs;”

Otherwise it reports:

  packages/sdk/src/validate.ts:83: “agent key expired or validity interval unbounded: tx could execute after agent_expiry_ms”

Reproduction sketch:
1. At 12:00:00, the genuine policy expires at 12:05:00.
2. The agent requests an otherwise valid 1,000,000-lovelace payment.
3. The CLI proposes an upper bound of 12:10:00 and rejects the proposal.
4. A transaction ending at 12:05:00 could satisfy the validator.
5. A policy whose entire lifetime is shorter than ten minutes never has a usable CLI spending interval.

Preconditions:
The grant has less than ten minutes remaining; all other policy conditions are satisfied.

Status: PROVEN BY CODE READING. The issue is the CLI’s chosen range, rather than the already known absolute-slot helper error.


Finding 13: Setup excludes valid collateral outputs sharing the seed’s transaction hash — Low

Severity justification: A normal self-split into seed and collateral outputs can leave setup incorrectly reporting insufficient collateral.

Exact location:
packages/cli/src/cli.ts:241, cmdWalletCreate

Exact code:

  packages/cli/src/cli.ts:241: “const seedUtxo = pickUtxo(ownerUtxos, 15_000_000n, "seed");”
  packages/cli/src/cli.ts:243: “ownerUtxos.filter((u) => u.input.txHash !== seedUtxo.input.txHash),”

The filter compares only the transaction hash, not the complete output reference.

Reproduction sketch:
1. O’s address holds two ADA-only outputs from one self-split:
   - H#0: 20,000,000 lovelace.
   - H#1: 5,000,000 lovelace.
2. pickUtxo selects H#0 as the seed.
3. The collateral filter removes both H#0 and H#1 because their transaction hashes equal H.
4. Setup fails with “no suitable collateral UTXO,” although H#1 is a distinct, adequate collateral output.

Preconditions:
The owner’s suitable outputs share a parent transaction, as commonly happens after a split.

Status: PROVEN BY CODE READING. Setup never reaches buildSetupTx in this case.


Finding 14: Bare numeric retry patterns classify permanent script failures as transient network failures — Low

Severity justification: A definitive rejection can trigger approximately three minutes of pointless resubmission before the CLI’s additional confirmation wait.

Exact location:
packages/sdk/src/submit.ts:33, isRetryableSubmitError
packages/sdk/src/submit.ts:55, submitTxWithRetry

Exact code:
The retry classifier includes an unrestricted substring match:

  packages/sdk/src/submit.ts:40: “/fetch failed|network error|502|503|504/i.test(text)”

On any match:

  packages/sdk/src/submit.ts:56: “if (!isRetryableSubmitError(e) || Date.now() - startedAt >= maxWaitMs) throw e;”
  packages/sdk/src/submit.ts:59: “await new Promise((resolve) => setTimeout(resolve, intervalMs));”

Reproduction sketch:
1. A submitter permanently rejects with:
   “script evaluation failed; measured memory 503000”
2. The “503” inside 503000 matches the supposed network-error branch.
3. With default settings, the SDK repeatedly submits the identical rejected transaction for approximately 180 seconds, around 37 immediate-failure attempts at five-second intervals.
4. The CLI then performs its 60-second confirmation fallback before surfacing the original rejection.
5. Equivalent accidental matches can occur in numeric diagnostics or hexadecimal references containing 502, 503, or 504.

Preconditions:
The error text contains one of those digit sequences, without necessarily describing an HTTP status.

Status: PROVEN BY CODE READING. This does not establish that RT-07 S4’s particular full error matched the expression; it establishes a separate classification error for concrete terminal-error strings.


Defences that held

- Setup creates the intended token pair under the CLI’s fixed SENTINEL asset name: the two mint quantities are “1” at packages/sdk/src/txbuild.ts:523 and :527. contracts/validators/policy_mint.ak:45 requires exactly SENTINEL=1 and STATE=1.

- Setup places SENTINEL with encodePolicyDatum(policy) at the owner address, and STATE with the SpendState datum at the derived script address: packages/sdk/src/txbuild.ts:498, :507, :535, and :541. The codecs match the validator’s constructor and field order: packages/sdk/src/datum.ts:100 and :146.

- Two setups with different seeds derive different policy scripts and identities through policyMintScript at packages/sdk/src/txbuild.ts:124 and :486. An existing Policy UTXO at the same owner address does not make the new setup reuse its policy ID. findPolicyUtxo matches the complete policy-ID-plus-name unit at packages/cli/src/tx.ts:87–89.

- Agent spending uses one explicitly supplied WalletFunds input at packages/sdk/src/txbuild.ts:300. The CLI chooses the largest funds UTXO at packages/cli/src/cli.ts:383; largestWalletUtxo uses a strict greater-than comparison at packages/cli/src/tx.ts:118, so ties retain the first matching candidate. A direct SDK caller chooses its walletUtxo explicitly.

- Funds change is an explicit script output with a WalletFunds inline datum. Its amount is exactly “walletLovelace - totalSpend” at packages/sdk/src/txbuild.ts:280, and it is emitted at :329–333. Ordinary fee change goes to agentAddress separately. This construction does not turn a one-ADA payment into a drain through agent change.

- The fixed spend builder forwards every non-lovelace state asset, including the STATE NFT, at packages/sdk/src/txbuild.ts:338–342. Freeze/unfreeze does the same at :402–406. Quantities are copied unchanged by nonLovelaceAssets at :208–211.

- Funds tokens are returned unchanged at packages/sdk/src/txbuild.ts:329–333. Recovery sums assets by unit at :215–222 and emits them to the owner at :453–456.

- A supplied STATE quantity of two would be forwarded as two; agent validation requires exactly one at contracts/validators/sentinel.ak:312. The legitimate one-shot mint cannot produce that quantity. I found no reachable duplicate-STATE mint path in setup.

- Both script inputs in an agent spend receive AgentSpend at packages/sdk/src/txbuild.ts:304 and :310. Freeze/unfreeze consumes the selected state input and does not add a WalletFunds script input at :388–406. The fixed redeemer lock and no_funds_spent requirements are respected by these normal constructions.

- The spend transition arithmetic matches the validator. packages/sdk/src/validate.ts:36 computes “state.windowStartMs + policy.windowMs”; :37 tests “spendMs >= windowEnd”. Rollover sets windowStartMs=spendMs and windowSpend=spendThisTx; otherwise it retains windowStartMs and sets “state.windowSpend + spendThisTx”. Both branches set lastSpendMs=spendMs and “nonce: state.nonce + 1”. These match contracts/validators/sentinel.ak:460–475.

- Builder validity conversion uses Mesh’s network slot configuration at packages/sdk/src/txbuild.ts:175–183. The next-state timestamp uses the enclosing slot’s start at :259, matching the lower-bound slot set at :313. These builders do not use the faulty public slotToPosixMs helper.

- Freeze/unfreeze preserves all state fields through object spread except the requested frozen flag and nonce increment at packages/sdk/src/txbuild.ts:370–374. For a correctly selected genuine state, this matches admin_transition’s field rules.

- CLI signer checks compare the actual loaded agent/owner key hashes at packages/cli/src/cli.ts:385, :458, :543, and :597. The transactions also require the relevant signer hash at packages/sdk/src/txbuild.ts:315, :396, and :450. Obtaining unsigned admin CBOR with the agent key does not supply the owner witness.

- Live builders call complete(), whereas offline builds call completeSync(), at packages/sdk/src/txbuild.ts:344, :407, :458, and :546. The existing fixed-code evidence at security/stress/07-fix-live-report.md:62–64 confirms build-time evaluation on the live path. I found no new proof that live transactions merely use underestimated declared budgets without evaluation.

- Collateral selection requires an ADA-only UTXO with at least 5,000,000 lovelace in the CLI, through packages/cli/src/tx.ts:68–77. No SDK code manually sets an inconsistent totalCollateral. The existing diagnostic at security/stress/02-concurrency-report.md:270–277 specifically confirms that regular-input/collateral overlap is legal and that Mesh declared totalCollateral correctly.

- An ordinary script failure remains visible in the propagated error. submitTxWithRetry rethrows non-matching errors at packages/sdk/src/submit.ts:56, and previewAndSubmit preserves a string/message when recording rejection at packages/cli/src/tx.ts:242. The RT-07 S4 rejection was an IsValid=True validation rejection, not evidence of an included invalid transaction charging collateral.

- Policy update rejects negative cooldown, non-positive window length, incompatible caps, malformed destination hashes, and unsupported policy versions through packages/sdk/src/datum.ts:198–217. A positive expiry in the past is permitted intentionally for revocation; cmdPolicyUpdate explicitly sets expiry to 1 at packages/cli/src/cli.ts:472–473.

- Recovery’s claimed ADA amount equals the explicit recovery output: packages/sdk/src/txbuild.ts:431 sums the selected inputs and :454 emits that sum to ownerAddress. The CLI confirms transaction existence rather than independently reading the recovered output amount. Finding 8 describes the new historical-confirmation concern; I have not repeated the known ambiguous-submit findings.
