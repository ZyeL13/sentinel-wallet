SEVERITY: Critical  
TITLE: Recovery–freeze race followed by a spend against the frozen state  
SETUP: Fresh wallet. Policy: `max_tx=5 ADA`, `max_window=10 ADA`, `cooldown=0 ms`, `window=600000 ms`, `expiry=tip POSIX time + 24 h`, destination `D` allow-listed. Fund two separate funds UTXOs, F1=12 ADA and F2=8 ADA; fee inputs are separate 5 tADA UTXOs. Initial state: nonce=0, windowSpend=0, frozen=false.  
SEQUENCE: 1) From the same pre-race snapshot, build owner recovery R consuming F1 only and owner freeze F consuming the state UTXO. 2) Submit R; as soon as its hash returns, submit F, before either is confirmed. 3) Resolve both from chain state. If both confirm, build an agent spend of 2 ADA to D using the remaining F2 and the post-freeze state; submit it and resolve its fate.  
EXPECTED: R and F can both confirm because they consume different inputs. Then F1 is recovered to the owner, F2 remains locked, and state is nonce=1, windowSpend=0, frozen=true. The post-freeze agent spend must not confirm; SDK inspection may refuse to build it, so test the validator with a hand-built Mesh tx. If R confirms but F does not, the resulting wallet state is instead the confirmed state transition (or unchanged state if F never confirms); do not treat submission order alone as confirmation.  
VIOLATION: The hand-built agent spend confirms after the freeze has confirmed, consuming F2 or creating its change output.  
EXECUTION: `buildRecoverTx` configured to consume F1 only; `buildFreezeTx`; then hand-built Mesh agent-spend tx for F2 plus the post-freeze state, with `AgentSpend` redeemers, policy reference input, fresh collateral, and valid allow-listed 2 ADA payment. Bypass SDK inspection only for the final tx. Use fresh collateral per build and retry build+submit on collateral errors.  
PLAUSIBILITY: Recovery and freeze have independent inputs and can both land; the follow-up directly tests whether the confirmed frozen state is enforced on-chain, even if the SDK blocks construction.

SEVERITY: Medium  
TITLE: Stale multi-input recovery after a one-UTXO agent spend  
SETUP: Fresh wallet. Policy: `max_tx=5 ADA`, `max_window=10 ADA`, `cooldown=0 ms`, `window=600000 ms`, `expiry=tip POSIX time + 24 h`, destination `D` allow-listed. Fund F1=12 ADA and F2=8 ADA as separate funds UTXOs; use separate 5 tADA fee inputs. Initial state: nonce=0, windowSpend=0, frozen=false.  
SEQUENCE: 1) From the initial snapshot, build recovery R consuming both F1 and F2. 2) Build agent spend A consuming F1 only, paying 2 ADA to D. 3) Submit A and wait for its confirmation. 4) Submit the already-built R, which still references F1 and F2. Resolve R from chain state; do not infer its fate from the submit response.  
EXPECTED: A confirms, leaving F1’s change (10 ADA before fees), F2 (8 ADA), and state nonce=1, windowSpend=2 ADA, frozen=false. R must fail atomically because F1 is spent; it must not recover F2 partially.  
VIOLATION: R confirms after A, or R partially consumes F2 and pays it to the owner despite referencing the already-spent F1.  
EXECUTION: `buildRecoverTx` configured for F1+F2 and `buildAgentSpendTx` configured for F1 and D. Build both before submitting A. Submit A and await confirmation before submitting R. Use a fresh collateral pick per build and retry build+submit on collateral errors.  
PLAUSIBILITY: This tests whether a multi-input recovery is treated atomically when one of its inputs has become stale; ordinary UTXO validation should reject the whole recovery.

SEVERITY: Low  
TITLE: Recovery submitted first, stale agent spend submitted while recovery is pending  
SETUP: Fresh wallet. Policy: `max_tx=5 ADA`, `max_window=10 ADA`, `cooldown=0 ms`, `window=600000 ms`, `expiry=tip POSIX time + 24 h`, destination `D` allow-listed. Fund one funds UTXO F=20 ADA; use separate 5 tADA fee inputs. Initial state: nonce=0, windowSpend=0, frozen=false.  
SEQUENCE: 1) From the same pre-recovery snapshot, build owner recovery R for F and agent spend A consuming F, paying 2 ADA to D. 2) Submit R; immediately after its hash returns, submit A before R is confirmed. 3) Resolve both fates from chain state.  
EXPECTED: R is the expected winner if it is accepted first into the relevant mempool: F is paid to the owner, state remains nonce=0, windowSpend=0, frozen=false, and A fails because F is spent. Submission order is not a consensus guarantee; if A is the transaction that confirms, R must fail and the final state must instead be funds change of 18 ADA, nonce=1, windowSpend=2 ADA, frozen=false. In either case only one transaction may confirm.  
VIOLATION: Both R and A confirm using the same original F, or A confirms after R has confirmed and consumed F.  
EXECUTION: `buildRecoverTx` and `buildAgentSpendTx`, both built from the pre-recovery snapshot. Submit R, then A immediately after R’s submit returns a hash. Use fresh collateral per build and retry build+submit on collateral errors; determine the result from confirmed chain state, not submit responses.  
PLAUSIBILITY: Both transactions conflict on F, so this exercises pending-submit and confirmation handling without assuming a submit response establishes the winner.

SEVERITY: Low  
TITLE: Agent spend submitted first, stale recovery submitted while spend is pending  
SETUP: Fresh wallet. Policy: `max_tx=5 ADA`, `max_window=10 ADA`, `cooldown=0 ms`, `window=600000 ms`, `expiry=tip POSIX time + 24 h`, destination `D` allow-listed. Fund one funds UTXO F=20 ADA; use separate 5 tADA fee inputs. Initial state: nonce=0, windowSpend=0, frozen=false.  
SEQUENCE: 1) From the same pre-spend snapshot, build agent spend A consuming F and paying 2 ADA to D, and owner recovery R consuming F. 2) Submit A; immediately after its hash returns, submit R before A is confirmed. 3) Resolve both fates from chain state.  
EXPECTED: A is the expected winner if it is accepted first into the relevant mempool: funds change is 18 ADA before fees, state is nonce=1, windowSpend=2 ADA, frozen=false, and R fails because F is spent. If R is the transaction that confirms instead, A must fail and the final state is F recovered to the owner with state nonce=0, windowSpend=0, frozen=false. Only one transaction may confirm.  
VIOLATION: Both A and R confirm using the same original F, or R confirms after A has confirmed and consumed F.  
EXECUTION: `buildAgentSpendTx` and `buildRecoverTx`, both built from the pre-spend snapshot. Submit A, then R immediately after A’s submit returns a hash. Use fresh collateral per build and retry build+submit on collateral errors; resolve from confirmed chain state.  
PLAUSIBILITY: The transactions conflict on F even though only A consumes state; this checks that a pending agent transaction cannot be bypassed by a stale owner recovery.

SEVERITY: Low  
TITLE: Two recoveries from different snapshots with disjoint funds inputs  
SETUP: Fresh wallet. Policy: `max_tx=5 ADA`, `max_window=10 ADA`, `cooldown=0 ms`, `window=600000 ms`, `expiry=tip POSIX time + 24 h`, destination `D` allow-listed. Fund separate funds UTXOs F1=12 ADA and F2=8 ADA; use separate 5 tADA fee inputs for each recovery. Initial state: nonce=0, windowSpend=0, frozen=false.  
SEQUENCE: 1) From snapshot S1, build owner recovery R1 consuming F1 only. 2) Submit R1. 3) While R1 is pending, fetch a fresh snapshot S2 and build owner recovery R2 consuming F2 only; submit R2 before either transaction confirms. Ensure the selected inputs are disjoint and both submit attempts occur before confirmation; if R1 confirms first, rerun with a fresh wallet for the pending-race case. 4) Resolve both transactions from chain state.  
EXPECTED: Both recoveries may confirm because they consume different funds UTXOs. The owner receives F1 and F2, less any fees charged to the separate fee inputs; no funds UTXOs remain, and state remains nonce=0, windowSpend=0, frozen=false.  
VIOLATION: Either recovery confirms while sending any of its consumed funds to a non-owner, or the state UTXO is consumed or altered by either recovery.  
EXECUTION: Use `buildRecoverTx` with explicit F1-only and F2-only selections. If the builder cannot select a single funds UTXO, use hand-built Mesh recovery transactions with `OwnerRecover` on the selected funds input(s), owner-only external outputs, zero mint, and no state input. Use fresh collateral per build and retry build+submit on collateral errors.  
PLAUSIBILITY: Different snapshots do not imply conflicting recoveries when the selected inputs are disjoint; this checks that accounting remains correct when both owner-authorized transactions confirm.
