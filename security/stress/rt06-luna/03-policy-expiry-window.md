SEVERITY: Medium
TITLE: Spend just before window rollover
SETUP: Fresh wallet; policy maxTx=8,000,000 lovelace, maxWindow=10,000,000 lovelace, cooldown=0 ms, window=300,000 ms, expiry=E (at least 10 minutes ahead), one allow-listed destination. Fund wallet funds with at least 20,000,000 lovelace and the agent fee wallet with pre-split 5 tADA UTXOs. Initial SpendState is nonce=0, last_spend_ms=0, window_spend=0, frozen=false.
SEQUENCE: 1) Agent spends 8,000,000 lovelace at lower bound S; wait for confirmation and read back the state. Record its window_start_ms=S. 2) Let B=S+300,000 ms; ensure B is a slot start (the Preprod slot length is 1,000 ms). Build a 3,000,000-lovelace spend with validity lower bound B−1,000 ms and upper bound B; sign with the agent and submit it early enough to be valid in that slot. 3) If step 2 fails without consuming inputs, build the same spend from the unchanged funds/state UTXOs with lower bound B and upper bound B+5,000 ms; submit and await confirmation.
EXPECTED: Step 2 fails because 8,000,000+3,000,000 exceeds the current window cap. Step 3 confirms: rollover occurs when lb >= window_start_ms+window_ms, and the new window contains only the 3,000,000-lovelace spend.
VIOLATION: The step-2 transaction confirms on-chain, or the step-3 transaction fails despite the unchanged state and a lower bound exactly B.
EXECUTION: Build setup and the seed spend with buildSetupTx and buildAgentSpendTx. For step 2, use a hand-built Mesh tx bypassing SDK inspection because the SDK should reject the over-window spend; for step 3 use buildAgentSpendTx. Set explicit validity bounds and verify the state datum after each attempt.
PLAUSIBILITY: The boundary is an equality check on a ledger lower bound; slot conversion or boundary rounding could make the SDK’s expected rollover differ from the validator’s.

SEVERITY: Medium
TITLE: Spend one slot before cooldown expires
SETUP: Fresh wallet; policy maxTx=2,000,000 lovelace, maxWindow=10,000,000 lovelace, cooldown=120,000 ms, window=600,000 ms, expiry=E (at least 10 minutes ahead), one allow-listed destination. Fund wallet funds with at least 10,000,000 lovelace and the agent fee wallet with pre-split 5 tADA UTXOs. Initial SpendState is nonce=0, last_spend_ms=0, window_spend=0, frozen=false.
SEQUENCE: 1) Agent spends 1,000,000 lovelace at lower bound L; wait for confirmation and read back last_spend_ms=L. 2) Let B=L+120,000 ms; ensure B is a slot start. Build a second 1,000,000-lovelace spend with lower bound B−1,000 ms and upper bound B; sign with the agent and submit before that validity interval closes. 3) If step 2 fails without consuming inputs, build the same spend from the unchanged UTXOs with lower bound B and upper bound B+5,000 ms; submit and await confirmation.
EXPECTED: Step 2 fails because its lower bound is less than last_spend_ms+cooldown_ms. Step 3 confirms because the validator permits equality at the cooldown boundary.
VIOLATION: The step-2 transaction confirms on-chain, or the step-3 transaction fails despite the unchanged state and a lower bound exactly B.
EXECUTION: Use buildSetupTx and buildAgentSpendTx for setup and the first spend. Hand-build step 2 in Mesh to bypass SDK inspection if it rejects the cooldown breach; use buildAgentSpendTx for step 3. Specify the lower and upper bounds explicitly and read back the state.
PLAUSIBILITY: A slot-boundary conversion error could make the submitted lower bound differ from the value used by the state transition’s cooldown check.

SEVERITY: Low
TITLE: Validity interval straddles agent expiry
SETUP: Fresh wallet; policy maxTx=2,000,000 lovelace, maxWindow=5,000,000 lovelace, cooldown=0 ms, window=600,000 ms, expiry=E, where E is a known future slot-start time at least 30 seconds ahead; one allow-listed destination. Fund wallet funds with at least 10,000,000 lovelace and the agent fee wallet with a pre-split 5 tADA UTXO. Initial SpendState is nonce=0, last_spend_ms=0, window_spend=0, frozen=false.
SEQUENCE: Before E, build a 1,000,000-lovelace agent spend with validity lower bound E−3,000 ms and upper bound E+1,000 ms. Include the Policy UTXO as a reference input, sign with the agent, and submit while the lower bound is still in the future.
EXPECTED: The transaction fails: its validity range is not entirely before E, even if the transaction is included before E.
VIOLATION: The transaction confirms on-chain with an upper validity bound greater than E.
EXECUTION: Use buildSetupTx for setup. Hand-build the spend in Mesh, bypassing SDK inspection if it rejects the interval; include the funds and state inputs, AgentSpend redeemers, the Policy reference input, collateral, and the explicit bounds. Await confirmation or failure.
PLAUSIBILITY: This isolates the expiry predicate from submission time; an incorrect interpretation of the finite upper bound could authorize a range that extends past expiry.

SEVERITY: Low
TITLE: Submit a pre-revoke spend after revoke confirmation
SETUP: Fresh wallet; policy maxTx=2,000,000 lovelace, maxWindow=5,000,000 lovelace, cooldown=0 ms, window=600,000 ms, expiry at least 10 minutes ahead, one allow-listed destination. Fund wallet funds with at least 10,000,000 lovelace and separately pre-split 5 tADA fee UTXOs for the owner and agent. Initial SpendState is nonce=0, last_spend_ms=0, window_spend=0, frozen=false.
SEQUENCE: 1) Choose a future slot-start time R. Before R, build and sign a 1,000,000-lovelace agent spend referencing the current Policy UTXO, with lower bound R−3,000 ms and upper bound R−1,000 ms; do not submit it. 2) The owner builds a plain policy-update tx consuming that Policy UTXO and recreating it with the same SENTINEL NFT and agent_expiry_ms=1. Submit the revoke and wait for confirmation at or after R. 3) Submit the previously signed spend after the revoke confirms.
EXPECTED: The spend does not confirm. Its validity interval has expired by step 3, and its referenced Policy UTXO has also been consumed by the revoke.
VIOLATION: The pre-signed spend confirms after the revoke has confirmed.
EXECUTION: Build setup with buildSetupTx. Build the revoke as a hand-built owner-signed Mesh tx that preserves the NFT and changes only the policy datum as specified. Hand-build and sign the spend before R; submit it only after the revoke confirmation. Record both transaction IDs and query confirmation status.
PLAUSIBILITY: This distinguishes submission time from validity time and tests whether a spent reference UTXO can be used after revocation; the ledger should reject both the expired interval and the consumed reference.

SEVERITY: Low
TITLE: Revoke and freeze land before an agent spend
SETUP: Fresh wallet; policy maxTx=2,000,000 lovelace, maxWindow=5,000,000 lovelace, cooldown=0 ms, window=600,000 ms, expiry at least 10 minutes ahead, one allow-listed destination. Fund wallet funds with at least 10,000,000 lovelace and separately pre-split 5 tADA fee UTXOs for the owner and agent. Initial SpendState is nonce=0, last_spend_ms=0, window_spend=0, frozen=false.
SEQUENCE: 1) From the initial snapshot, the owner builds a policy-update tx setting agent_expiry_ms=1 and a buildFreezeTx freeze; use distinct owner fee UTXOs. 2) Submit both and wait until both are confirmed, in either order. 3) Using the resulting frozen state and revoked Policy UTXO, build a 1,000,000-lovelace agent spend with a lower bound in the current slot, signed by the agent. Submit it.
EXPECTED: The update and freeze may both confirm because they consume different UTXOs. The agent spend fails: its policy reference is revoked and its state input is frozen.
VIOLATION: The agent spend confirms after both the revoke and freeze have confirmed.
EXECUTION: Use buildSetupTx and buildFreezeTx. Build the policy update as a hand-built owner-signed Mesh tx preserving the NFT. Hand-build the final spend in Mesh, bypassing SDK inspection if necessary; include the current Policy reference input, funds and state inputs, AgentSpend redeemers, and collateral.
PLAUSIBILITY: This exercises the independent policy/state transition race and verifies that neither transition leaves a spendable combination of revoked policy and frozen state.
