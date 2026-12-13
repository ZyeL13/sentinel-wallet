I’ll trace the monitor events, CLI reporting, agent spends, and validator checks, then compare any findings against the excluded reports. I’ll keep the review read-only and stay within the permitted repo directories.
The CLI’s state readers select any decodable SpendState datum without checking the new State NFT. I’m tracing the consequences and checking whether this is distinct from the previously reported wrong-datum funding issue. I’m also checking when CLI and agent results become confirmed successes.
I found a concrete extension of the phantom-state issue: the CLI can confirm a freeze of a state-shaped UTXO that has no State NFT, while leaving the genuine state active. I also found that wallets share the default event log and history does not filter by wallet identity. I’m checking the remaining findings against the exclusions before drafting the report.
The SDK and validator use matching window rollover and cooldown arithmetic for normal slot-aligned inputs. The strongest new issues are around wallet identity and emergency actions: a confirmed freeze can affect a decoy state, history can show another wallet’s frozen flag, and policy lookup failure blocks the CLI’s freeze and recovery paths. I’m keeping the known submission-ambiguity and stale-read findings out of the new-finding count.
The wallet-identity mismatch also reaches policy updates. A config pairing wallet A’s script address with wallet B’s Policy NFT can show A’s address, confirm a revocation of B, and leave A’s agent active. The spend builder checks that address/NFT pairing, but the policy-update command does not. I’m separating these new paths from the known findings in the report.
The strongest new finding is a confirmed freeze of a decoy SpendState UTXO: the CLI can report confirmation and record frozen=true while the genuine State NFT UTXO remains active.

Review performed by source reading only. No files were changed, and no builds, tests, fixes, or transactions were run. All paths below are relative to /home/hatch/workspace/sentinel-wallet/. “PROVEN BY CODE READING” describes the source-level result under the stated preconditions; none of these reproduction sketches was executed.

1. Confirmed freeze can affect a decoy state while the genuine wallet remains active — Medium

Severity justification: the owner can complete an emergency freeze and receive a confirmed result without disabling subsequent agent payments.

Exact locations:
- packages/cli/src/tx.ts:126–147, findSentinelUtxos
- packages/agent-langchain/src/chain.ts:73–97, findSentinelUtxos
- packages/sdk/src/txbuild.ts:360–408, buildFreezeTx
- contracts/validators/sentinel.ak:499–553, admin_transition
- packages/cli/src/cli.ts:577–587, cmdFreeze

Exact code:

The CLI chooses state by datum and overwrites the previous selection:

    if (decoded.kind === "WalletFunds") walletUtxos.push(utxo);
    else {
      stateUtxo = utxo;
      state = decoded.state;
    }

There is no State NFT check in that selection. The LangChain reader repeats the same logic at chain.ts:90–94.

The freeze builder spends whichever state UTXO it receives, at txbuild.ts:389–394:

    .spendingPlutusScriptV3()
    .txIn(...utxoToInput(input.stateUtxo))
    .txInScript(scriptCbor)
    .txInInlineDatumPresent()
    .txInDatumValue(stateDatumIn, "Mesh")
    .txInRedeemerValue(redeemer, "Mesh", ADMIN_EX_UNITS)

The admin validator requires one state input and preserves its value, but does not authenticate it with the State NFT:

    let state_ins = state_inputs_full(tx, own_addr)
    expect [state_in] = state_ins
    let outs_full = state_outputs_full(tx, own_addr)
    expect [state_out] = outs_full

    let state_value_ok = state_out.value == state_in.output.value

Its final condition is:

    no_funds_spent && owner_ok && direction_ok && state_value_ok && fields_ok && is_zero(tx.mint)

After confirmation, the CLI records the wallet as frozen:

    if (submitted?.confirmed) {
      appendEvent(config.monitorLogPath, {
        kind: kind === "freeze" ? "wallet_frozen" : "wallet_unfrozen",
        txHash: submitted.txHash,
        detail: { nonce: nextState.nonce },
      });

Reproduction sketch:
1. A wallet has 20,000,000 lovelace of WalletFunds and genuine state G, carrying its State NFT, with frozen=false.
2. Someone creates a second UTXO D at the same script address: 2,000,000 lovelace, a valid SpendState datum with the public owner PKH, nonce=777, frozen=false, and no State NFT.
3. The provider returns G before D. The CLI selects D.
4. The owner runs freeze --yes. The transaction consumes D and recreates D with nonce=778 and frozen=true.
5. admin_transition accepts that transition: D has the correct owner signature, preserves its full value, changes direction correctly, and consumes no WalletFunds.
6. The CLI prints its normal “confirmed: …” line and records wallet_frozen/state_changed with frozen=true.
7. G was never consumed and remains unfrozen. An agent using G explicitly can still make a policy-compliant 4,000,000-lovelace payment.

The normal readers may subsequently choose frozen D and refuse their own spends. That does not prevent a malicious agent from using genuine G.

Preconditions: a decoy datum-bearing UTXO exists; the read order selects it last; the owner performs an ordinary freeze.

Status: PROVEN BY CODE READING.

Novelty: RT-05-04 already establishes that phantom state UTXOs exist. The new consequence is that an actual, valid, confirmed admin transaction can freeze the phantom and generate affirmative freeze reporting while genuine spending authority remains active. This does not reopen the fixed forged-state AgentSpend bypass.


2. A mismatched config can confirm revocation of wallet B while presenting wallet A — Medium

Severity justification: an operator can believe an intended wallet’s agent was revoked while that wallet remains spendable.

Exact locations:
- packages/cli/src/cli.ts:134–153, cmdInit
- packages/cli/src/status.ts:59–115 and 120–129, readWalletStatus/formatStatus
- packages/cli/src/cli.ts:453–534, cmdPolicyUpdate
- packages/sdk/src/txbuild.ts:282–290, buildAgentSpendTx, for the corresponding check that exists on spends

Exact code:

init stores the supplied script address and NFT identity independently:

    sentinelAddress,
    policyAddress,
    policyNft: { policyId, assetNameHex },

Status reads the two addresses independently:

    walletUtxos = await provider.fetchAddressUTxOs(config.sentinelAddress);
    policyUtxos = await provider.fetchAddressUTxOs(config.policyAddress);

It identifies the policy using only the configured NFT unit:

    const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;

The rendered status combines those results:

    `Sentinel address: ${s.sentinelAddress}`,

    ? `Policy: v${s.policy!.policyVersion} agent=${s.policy!.agentPkh.slice(0, 12)}… max_tx=${s.policy!.maxTxLovelace} max_window=${s.policy!.maxWindowSpending} expiry_ms=${s.policy!.agentExpiryMs} destinations=${s.policy!.allowedDestinations.length}`

policy update similarly finds and updates the configured NFT, without checking its relationship to sentinelAddress:

    const { utxo: policyUtxo, policy: current } = await findPolicyUtxo(provider, config);

    const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
    builder
      .txIn(policyUtxo.input.txHash, policyUtxo.input.outputIndex, policyUtxo.output.amount, policyUtxo.output.address)
      .txOut(owner.address, [
        { unit: "lovelace", quantity: lovelaceOf(policyUtxo).toString() },
        { unit: nftUnit, quantity: "1" },
      ])
      .txOutInlineDatumValue(encodePolicyDatum(next), "Mesh")

Revocation changes the selected policy:

    agentExpiryMs: revoke
      ? 1
      : (parseIntArg(flag(args, "--expiry-ms"), "--expiry-ms") ?? current.agentExpiryMs),

Reproduction sketch:
1. The same owner controls wallets A and B, with different Policy NFTs and parameterised script addresses.
2. A config accidentally pairs sentinelAddress=A with policyNft=B and the shared owner’s policyAddress. init accepts this combination.
3. wallet status prints A’s address, balance and state alongside B’s policy.
4. The operator runs policy update --revoke --yes, intending to revoke A.
5. The command consumes B’s Policy NFT UTXO, sets B’s expiry to 1, confirms, and records policy_updated/agent_revoked.
6. A’s policy UTXO is untouched. A’s agent can still pay 4,000,000 lovelace under A’s original policy.
7. Subsequent status still combines A’s state with B’s revoked policy, reinforcing the incorrect state assessment.

Preconditions: two wallets under the same owner; mixed configuration fields, for example during import or configuration switching.

Status: PROVEN BY CODE READING.

The spend builder already recognises this binding requirement:

    if (sentinelAddress !== config.sentinelAddress) {
      throw new Error(
        "sentinel address mismatch: parameterised script does not match config.sentinelAddress — re-run init with the applied address",
      );

That check is absent from policy update and status.


3. History applies genuine events from one wallet to another wallet — Medium

Severity justification: a valid freeze event for A can suppress a necessary freeze of active wallet B.

Exact locations:
- packages/cli/src/config.ts:24–25, defaultMonitorLogPath
- packages/cli/src/cli.ts:145–152, cmdInit
- packages/cli/src/cli.ts:187–212, cmdHistory
- packages/monitor/src/index.ts:34–45 and 103–115, SentinelEvent/apply

Exact code:

Every default config uses the same log:

    export function defaultMonitorLogPath(): string {
      return join(homedir(), ".config", "sentinel", "events.jsonl");

History replays every line into one monitor:

    const monitor = new SentinelMonitor();
    for (const line of log.split("\n")) {
      if (!line.trim()) continue;
      try {
        monitor.record(JSON.parse(line) as never);
      } catch {

Freeze events directly change the single frozen flag:

    case "wallet_frozen":
      this.frozen = true;
      break;
    case "wallet_unfrozen":
      this.frozen = false;

History prints that flag without a wallet identifier:

    console.log(`frozen: ${s.frozen ?? "unknown"}  policy_version: ${s.policyVersion ?? "unknown"}`);

SentinelEvent has no required wallet address, Policy NFT identity, or state reference. CLI-produced freeze events do not supply such an identity in detail either.

Reproduction sketch:
1. Initialise A, freeze A successfully, and retain its genuine wallet_frozen event in the default log.
2. Run init for an existing, active wallet B. init changes the config but neither replaces the log nor records B’s current state.
3. Run history.
4. It prints frozen: true from A’s event, although B remains active.
5. An operator relying on that result declines to freeze B. B’s agent can make a real payment.

All events in this sketch are genuine, unique and correctly ordered. A’s reported frozen flag is still correct for A.

Preconditions: wallet switching under the same default log path.

Status: PROVEN BY CODE READING.

Novelty: this is missing wallet identity, independent of the duplicate/order/replay defects in R4-06.


4. CLI emergency freeze and recovery unnecessarily depend on locating the Policy UTXO — Medium

Severity justification: the CLI can block an otherwise valid emergency action while the wallet’s agent remains authorised.

Exact locations:
- packages/cli/src/cli.ts:537–545, cmdFreeze
- packages/cli/src/cli.ts:591–599, cmdRecover
- packages/cli/src/tx.ts:85–95, findPolicyUtxo
- contracts/validators/sentinel.ak:499–553 and 560–581, admin_transition/owner_recover

Exact code:

Freeze first requires a policy read:

    const { policy } = await findPolicyUtxo(provider, config);
    const { stateUtxo, state } = await findSentinelUtxos(provider, config);
    if (owner.pkh !== policy.ownerPkh) {
      fail("the owner key in SENTINEL_OWNER_MNEMONIC does not match the policy owner_pkh");

Recovery does the same:

    const { policy } = await findPolicyUtxo(provider, config);
    const { walletUtxos } = await findSentinelUtxos(provider, config);

The lookup fails if the NFT has moved from the configured address:

    throw new Error("policy NFT UTXO not found at the policy address — is the wallet initialised?");

The validator deliberately permits policy-independent emergency actions:

    // Deliberately does NOT depend on the Policy UTXO: an emergency freeze
    // must work even if the policy reference is unavailable. Owner
    // authority comes from the state datum itself.

Its actual freeze authority check is:

    let owner_ok = list.has(tx.extra_signatories, owner_pkh)

owner_recover likewise checks the WalletFunds datum owner and recipients, without policy_from_refs.

Reproduction sketch:
1. The owner moves the Policy NFT, with its intact policy datum, to another address it controls—for example a different address with the same payment key.
2. The CLI config retains the old policyAddress.
3. The owner invokes freeze --yes during an incident.
4. findPolicyUtxo fails before the valid state-owned freeze can be built.
5. recover fails at the same preliminary lookup.
6. An agent that knows the NFT’s actual new reference can continue spending: agent authorisation authenticates the NFT reference, not its historical holding address.

Preconditions: the policy location changes, or policy-address reads fail independently of state/funds reads.

Status: PROVEN BY CODE READING.

Novelty: the incorrect dependency is present even with accurate, fresh provider results. This is not R4-03’s empty-read ambiguity.


5. A chain rollback leaves a previously genuine freeze permanently authoritative locally — Medium

Severity justification: a real freeze that is subsequently rolled back can produce a false “already frozen” safety assessment.

Exact locations:
- packages/monitor/src/index.ts:16–32, event kinds
- packages/monitor/src/index.ts:94–119, apply
- packages/monitor/src/index.ts:131–150, snapshot
- packages/cli/src/tx.ts:261–270, previewAndSubmit
- packages/agent-langchain/src/adapter.ts:286–288, confirmSpend

Exact code:

A confirmed observation becomes a durable local fact:

    case "wallet_frozen":
      this.frozen = true;
      break;

Confirmed spend accounting is append-only:

    this.confirmedSpends.push({ atMs: Date.parse(e.observedAt), lovelace: BigInt(e.lovelace) });

The only generic corrective state fields handled are nonce and frozen:

    case "state_changed":
      if (typeof e.detail?.nonce === "number") this.lastStateNonce = e.detail.nonce;
      if (typeof e.detail?.frozen === "boolean") this.frozen = e.detail.frozen;
      break;

Other kinds have no corrective effect:

    default:
      break;

The event union has no rollback/invalidation event. snapshot returns frozen and the accumulated confirmed spends without a confirmation block, finality status, or observation-age field.

Reproduction sketch:
1. A genuine freeze F is included and observed. The CLI records wallet_frozen and state_changed; the monitor correctly reports frozen=true.
2. A chain rollback removes F and restores the prior active state UTXO.
3. No new local admin command runs. The CLI has no background reconciliation path, and the monitor has no rollback event handling.
4. The snapshot continues to report frozen=true.
5. An operator declines to issue another freeze, while an agent can spend from the restored active state.

A corresponding spend rollback also leaves the removed payment in confirmedSpends. Even manually recording an accurate state_changed with the restored nonce/windowSpend cannot correct the spend total: apply ignores detail.windowSpend.

Preconditions: a rollback removes an already observed transaction before finality.

Status: PROVEN BY CODE READING. A controlled rollback/provider mock would confirm the end-to-end presentation; no rollback was induced.

Novelty: the original events were true when recorded. There are no fabricated confirmations, duplicate events, stale-event replays or out-of-order delivery.


6. Monitor-log failures are silently converted into apparently usable history — Medium

Severity justification: a confirmed unfreeze can be omitted while history continues to assert the old frozen state.

Exact locations:
- packages/cli/src/tx.ts:162–174, appendEvent
- packages/cli/src/cli.ts:187–203, cmdHistory

Exact code:

All append errors are discarded:

    try {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(
        logPath,
        JSON.stringify({ observedAt: new Date().toISOString(), ...event }) + "\n",
      );
    } catch {
      // Monitoring is best-effort; the command's result stands on its own.
    }

All history-read errors are presented as absence of events:

    try {
      log = readFileSync(config.monitorLogPath, "utf8");
    } catch {
      console.log("no events recorded yet.");
      return;
    }

Replay errors are also silently suppressed:

    try {
      monitor.record(JSON.parse(line) as never);
    } catch {
      // Skip a corrupt line; the log is append-only and local.
    }

Reproduction sketch:
1. The readable log ends with an accurate frozen=true state.
2. The log filesystem becomes read-only.
3. Another local session successfully unfreezes the wallet. Chain state becomes frozen=false.
4. Both confirmation tracking and the wallet_unfrozen/state_changed appends fail silently.
5. The command still prints its confirmed result and returns normally.
6. A later history read succeeds against the old log and prints frozen: true. An incident response based on that result misses the necessary new freeze.

Separately, EACCES while reading an existing log prints “no events recorded yet.” and exits normally, although the actual condition is unavailable history.

Preconditions: an append or read failure such as a read-only filesystem, ENOSPC, or EACCES.

Status: PROVEN BY CODE READING.

Novelty: this requires neither a process crash nor submission ambiguity. The command observes confirmation and then silently loses its monitoring evidence.


7. Wallet creation adopts an unconfirmed address and prints “wallet created” — Medium

Severity justification: a known unconfirmed setup can become the active funding target even if its State NFT and policy never exist on-chain.

Exact locations:
- packages/cli/src/tx.ts:261–275, previewAndSubmit
- packages/cli/src/cli.ts:303–316, cmdWalletCreate
- packages/cli/src/cli.ts:331–350, cmdWalletFund

Exact code:

Confirmation timeout returns a non-null object:

    console.log("not confirmed within 180s — check `sentinel wallet status` later.");

    return { txHash: submitted, confirmed };

Creation tests only whether that object exists:

    if (submitted) {
      const saved: CliConfig = {

It saves and announces creation before testing confirmed:

    saveConfig(saved);
    console.log("wallet created and config saved.");
    console.log(`sentinel address: ${sentinelAddress}`);
    console.log(`policy NFT policy id: ${policyId}`);
    if (submitted.confirmed) {

Funding uses the saved script address without checking setup completion:

    .txOut(config.sentinelAddress, [{ unit: "lovelace", quantity: amount.toString() }])
    .txOutInlineDatumValue(walletDatum, "Mesh")

Reproduction sketch:
1. The submitter returns setup hash H normally.
2. H does not confirm—for example, a competing transaction consumes its seed before inclusion.
3. The confirmation wait returns false.
4. Output includes both “not confirmed within 180s …” and “wallet created and config saved.”
5. The command exits normally and replaces the active config.
6. The operator funds that address with 20,000,000 lovelace using wallet fund.
7. The funding can confirm even though setup H can no longer mint the Policy/State NFTs. Agent spends cannot operate, and the normal CLI recovery path cannot find a policy.

A manually constructed owner recovery remains possible; this is not a claim of permanent loss.

Preconditions: a successful submission response followed by no setup confirmation.

Status: PROVEN BY CODE READING.

Novelty: R4-06 already covers the unresolved outcome representation. This is additional evidence of a downstream logic error: cmdWalletCreate positively announces creation and persists operational configuration despite explicitly receiving confirmed=false.


8. The LangChain runner exits successfully after a definite policy rejection — Low

Severity justification: shell automation can treat a rejected payment as completed, although the tool’s JSON correctly says it failed.

Exact locations:
- packages/agent-langchain/src/sentinel-tool.ts:148–153, executeSentinelSpend
- packages/agent-langchain/src/run.ts:259–264, cmdSpend
- packages/agent-langchain/src/run.ts:266–283, main

Exact code:

A policy refusal is returned normally:

    return {
      ok: false,
      rejected: true,
      stage: outcome.stage,
      reasons: outcome.reasons,
    };

The runner prints results but never checks them:

    const { finalMessage, toolResults } = await runSentinelTask(agentGraph, task);
    console.log("\n--- agent reply ---");
    console.log(finalMessage);
    console.log("\n--- sentinel_spend tool result(s) ---");
    for (const r of toolResults) console.log(JSON.stringify(r, null, 2));

main assigns a failure exit only when an exception escapes:

    } catch (e) {
      console.error(`\nFAILED: ${e instanceof Error ? e.message : String(e)}`);
      if (e instanceof Error && e.stack) console.error(e.stack);
      process.exit(1);

Reproduction sketch:
1. Request a 6,000,000-lovelace payment under the runner’s 5,000,000 max_tx policy.
2. The model calls sentinel_spend with those exact terms.
3. The tool returns ok=false, rejected=true, stage=sdk; nothing is submitted.
4. cmdSpend prints the rejection and returns normally, producing process exit 0.
5. A workflow such as “mark invoice paid only if the spend command succeeds” advances its paid state incorrectly.

The same normal exit occurs when the model completes without making any payment tool call.

Preconditions: a consumer uses the payment command’s exit status to determine payment completion.

Status: PROVEN BY CODE READING, conditional on a normal agent result containing the structured rejection.


9. SDK spend accounting disagrees with the validator for an allowed agent destination — Low

Severity justification: a proposal that passes inspection cannot execute, even when the owner explicitly allowed that destination.

Exact locations:
- packages/sdk/src/validate.ts:19–21 and 96–104, spendOf/inspectAgentSpend
- contracts/validators/sentinel.ak:249–261, spend_outputs
- contracts/validators/sentinel.ak:381–399, agent_spend_wallet

Exact code:

The SDK counts every requested payment:

    return payments.reduce((acc, p) => acc + p.lovelace, 0n);

The validator excludes all outputs to the agent payment key:

    o.address != own_addr
      && when o.address.payment_credential is {
        VerificationKey(pkh) -> pkh != agent
        Script(_) -> True
      }

It then requires:

    let amount_ok = spend > 0 && spend <= policy.max_tx_lovelace

and:

    lovelace_of(fund_out.value) == lovelace_of(fund_in.output.value) - spend

Reproduction sketch:
1. The policy permits the agent’s PKH as a destination, with max_tx=5,000,000 and adequate window capacity.
2. Propose 2,000,000 lovelace to that address from a 20,000,000-lovelace funds UTXO.
3. Inspection counts spend=2,000,000, accepts it, and computes windowSpend+2,000,000.
4. The builder creates 18,000,000 wallet change.
5. The validator excludes the payment as agent change, computes spend=0, and rejects both positive-spend and wallet-conservation conditions.

Preconditions: the agent’s payment key appears in allowedDestinations.

Status: PROVEN BY CODE READING.

Normal live building should fail during script evaluation. This does not demonstrate a fee or collateral charge.


10. SDK treats reserved asset policies as permission to make token payments — Low

Severity justification: inspection approves token payments that the v1 validator unconditionally rejects.

Exact locations:
- packages/sdk/src/validate.ts:106–110, inspectAgentSpend
- contracts/validators/sentinel.ak:70–73 and 287–289, PolicyDatum/outputs_ada_only
- contracts/validators/sentinel.ak:381–384, agent_spend_wallet

Exact code:

SDK validation permits an asset when its policy ID appears in the list:

    for (const a of p.assets) {
      if (!policy.allowedAssetPolicies.includes(a.policyId)) {
        reasons.push(`asset policy ${a.policyId} is not in allowed_asset_policies (ADA-only in v1)`);
      }
      if (a.quantity <= 0n) reasons.push(`asset ${a.policyId} quantity must be positive`);

The validator does not use that list to authorise external tokens:

    fn outputs_ada_only(outputs: List<Output>) -> Bool {
      list.all(outputs, fn(o) { is_zero(without_lovelace(o.value)) })
    }

Reproduction sketch:
1. An owner-created policy contains allowedAssetPolicies=[P].
2. A direct SDK caller proposes 2,000,000 lovelace plus one token under P to an allowed non-agent destination.
3. The fee payer has the token, so token availability need not be the failure.
4. Inspection accepts the positive quantity under P.
5. The validator rejects the external output through outputs_ada_only.

Preconditions: a non-empty reserved asset-policy list and a direct SDK/adapter token proposal. The current CLI and model-facing tool use ADA-only payments.

Status: PROVEN BY CODE READING.


11. Expiry inspection checks a different upper bound from the one serialized — Low

Severity justification: a sub-slot boundary can falsely reject a transaction whose actual ledger validity interval is entirely before expiry.

Exact locations:
- packages/sdk/src/txbuild.ts:259–264 and 313–314, buildAgentSpendTx
- packages/sdk/src/time.ts:26–32, intervalEntirelyBefore
- contracts/validators/sentinel.ak:349 and 418, agent expiry checks

Exact code:

The SDK normalises the lower bound, but inspects the unnormalised upper bound:

    const spendMs = slotStartMsOf(input.validityLowerMs, config.network);
    const proposal = {
      payments: payments.map(toExternalPayment),
      signers: [policy.agentPkh],
      validityLowerMs: spendMs,
      validityUpperMs: input.validityUpperMs,

Inspection requires:

    return validityUpperMs <= expiryMs;

The builder serializes an enclosing slot instead:

    .invalidBefore(slotOf(input.validityLowerMs, config.network))
    .invalidHereafter(slotOf(input.validityUpperMs, config.network))

The validator evaluates the serialized ledger interval:

    let expiry_ok = is_entirely_before(tx.validity_range, policy.agent_expiry_ms)

Reproduction sketch:
1. Let expiry E be exactly on a one-second slot boundary.
2. Choose a valid lower bound well before E and requested upper bound U=E+500 ms.
3. slotOf(U) identifies the slot starting at E. The actual invalidHereafter boundary is E, excluding execution at or after E.
4. Inspection nevertheless compares E+500 to E and rejects the proposal as expired.
5. Supplying upper=E permits the same intended ledger interval.

Preconditions: a requested upper bound falls after expiry within a slot whose serialized upper boundary is at or before expiry; all other checks pass.

Status: PROVEN BY CODE READING.

This is a conservative false rejection, not an expiry bypass. It is separate from the known incorrect absolute-slot helper and tip-anchored cooldown findings.


12. LangChain inspection asserts the policy’s signer instead of checking its actual agent key — Low

Severity justification: after rotation, a retired agent can receive an SDK acceptance for a transaction it cannot authorise.

Exact locations:
- packages/agent-langchain/src/adapter.ts:108–117, constructor
- packages/agent-langchain/src/adapter.ts:170–185, proposeSpend
- packages/agent-langchain/src/adapter.ts:274–277, createLiveAdapter
- packages/sdk/src/txbuild.ts:315, buildAgentSpendTx
- packages/cli/src/cli.ts:385–387, the corresponding CLI check

Exact code:

The adapter stores its actual agent identity:

    readonly agentPkh: string;

    this.agentPkh = agentPkh;

But its proposal claims the policy’s identity:

    signers: [policy.agentPkh],

The live signer remains the configured agent wallet:

    signWithAgentKey: (hex) => ctx.agentWallet.signTx(hex, true),

The transaction requires the new policy agent:

    .requiredSignerHash(policy.agentPkh)

Reproduction sketch:
1. A long-lived adapter holds agent A’s hot key.
2. The owner rotates the policy agent to B.
3. The adapter reads the fresh policy and state. No stale read is required.
4. proposeSpend passes [B] to inspectAgentSpend despite holding A’s signing wallet.
5. Inspection and construction can succeed.
6. The transaction is signed with A and fails authorisation for required signer B.

Preconditions: policy rotation while an old adapter instance remains in use; otherwise sufficient current inputs.

Status: PROVEN BY CODE READING.

The main CLI already checks this relationship explicitly:

    if (agent.pkh !== policy.agentPkh) {
      fail("the agent key in SENTINEL_AGENT_MNEMONIC does not match the policy agent_pkh");
    }


13. Direct SDK inspection does not bind recipientPkh to the output address — Low

Severity justification: it can approve a destination assertion that differs from the transaction it constructs.

Exact locations:
- packages/sdk/src/txbuild.ts:136–140, ResolvedPayment
- packages/sdk/src/txbuild.ts:225–233, toExternalPayment
- packages/sdk/src/txbuild.ts:319–324, buildAgentSpendTx
- packages/sdk/src/validate.ts:101–104, inspectAgentSpend
- contracts/validators/sentinel.ak:279–281, destinations_allowed

Exact code:

A payment contains independently supplied address and credential fields:

    export interface ResolvedPayment {
      address: string;
      recipientPkh: string;
      lovelace: bigint;

Inspection receives the asserted hash:

    recipientPkh: p.recipientPkh,

The constructed output uses the independent address:

    builder.txOut(payment.address, amount);

The validator checks the actual output credential:

    when o.address.payment_credential is {
      VerificationKey(pkh) -> list.has(allowed, pkh)
      Script(_) -> False
    }

Reproduction sketch:
1. A policy allows address A’s payment key and disallows B’s.
2. A direct SDK client supplies address=B, recipientPkh=A’s hash, lovelace=2,000,000—for example after replacing an address while retaining a cached hash.
3. Inspection accepts the allow-list check.
4. The builder constructs an output to B.
5. Validator evaluation rejects it.

Preconditions: a direct SDK/adapter caller supplies inconsistent resolved metadata.

Status: PROVEN BY CODE READING.

The model-facing tool and main CLI derive recipientPkh from the same destination address immediately before use, so this mismatch is not directly model-controlled on those paths.


Monitor transition inventory and producer coverage

The reducer’s state transitions are narrowly defined:

- spend_confirmed: overwrites lastSpendAt and appends its amount to confirmedSpends; does not update nonce.
- wallet_frozen / wallet_unfrozen: changes frozen only.
- policy_updated: conditionally changes policyVersion and agentExpiryMs.
- state_changed: conditionally changes nonce and frozen only.
- agent_registered, agent_rotated, agent_revoked and wallet_recovered: no reducer state change.
- Submission, SDK acceptance and rejection events: no spend-accounting change.
- An unknown runtime kind reaches default and is ignored by apply, although record has already stored the event. JSON history uses “as never”, so TypeScript’s event union is not runtime validation.

Locations: packages/monitor/src/index.ts:83–119; packages/cli/src/cli.ts:196–203.

Consequences relevant to the requested traces:

- A submitted-but-never-confirmed spend does not itself poison confirmedWindowSpendLovelace. Only spend_confirmed appends to that accounting array.
- Ordinary confirmed CLI spends do not produce state_changed. cmdAgentSpend supplies detail={to} to confirmation tracking at cli.ts:442–449. Thus, after create→spend, lastStateNonce remains the creation nonce even though the chain nonce advanced. The next freeze/unfreeze updates it again.
- Creation emits agent_registered with agentPkh/policyVersion, but no expiry, at cli.ts:317–320. The monitor ignores that kind. Initial expiry warnings therefore remain unavailable until an appropriate policy_updated event supplies expiry.
- policyVersion is a schema version constrained to 1, not a policy revision counter. It cannot identify whether limits or destinations changed.
- The LangChain spending implementation contains no monitor-event emission. Its returned result must be integrated separately into any submission-driven monitor.
- There is no process-external freeze/policy discovery in SentinelMonitor. wallet status reads chain state but does not reconcile it into that monitor or history.
- Snapshot exposes no state-observation age or confirmation/finality position. lastSpendAt dates a spend observation, not the freshness of policy/frozen state.

I have not promoted missing inputs, fabricated inputs, duplicate/order handling, or the all-time “window” sum into additional findings.


Window arithmetic comparison

For normal supported inputs, the SDK and validator use matching rollover arithmetic.

packages/sdk/src/validate.ts:36–42:

    const windowEnd = state.windowStartMs + policy.windowMs;
    if (spendMs >= windowEnd) {
      return {
        ownerPkh: state.ownerPkh,
        lastSpendMs: spendMs,
        windowStartMs: spendMs,
        windowSpend: spendThisTx,

The non-rollover branch at :48–52 uses:

    lastSpendMs: spendMs,
    windowStartMs: state.windowStartMs,
    windowSpend: state.windowSpend + spendThisTx,
    nonce: state.nonce + 1,

contracts/validators/sentinel.ak:460–464:

    let rolled = lb >= old_start + policy.window_ms
    let expected_start = if rolled { lb } else { old_start }
    let expected_spend = if rolled { spend } else { old_spend + spend }
    // Cooldown: skipped when the state has never been spent (`last == 0`).
    let cooldown_ok = old_last == 0 || lb >= old_last + policy.cooldown_ms

The SDK’s matching cooldown condition is validate.ts:118:

    if (state.lastSpendMs !== 0 && !intervalStartsAtOrAfter(spendMs, state.lastSpendMs + policy.cooldownMs)) {

buildAgentSpendTx normalises spendMs to the slot start before computing the next state, at txbuild.ts:259–270. No additional normal-range rollover-boundary discrepancy was found. The monitor has no separate rollover implementation to compare; its existing all-time summation is excluded R4-06.


Inspection-versus-validator checklist

- Policy version: both require version 1. SDK validate.ts:70; validator sentinel.ak:138–141.
- Policy authentication: inspection takes an already supplied PolicyDatum and cannot authenticate an NFT/reference itself. CLI and agent policy readers check the exact NFT unit; the validator independently authenticates the reference. Mixed config binding is Finding 2.
- State identity: inspection’s consumesState/recreatesState booleans do not prove NFT ownership or UTXO identity. The validator checks the State NFT. State-reader/admin consequences are Finding 1.
- State owner: the current working-tree validator checks state owner against policy owner at sentinel.ak:367–368 and 467–468. In the source read here, this is also an on-chain check.
- Frozen state: inspection rejects state.frozen; the validator requires the input and output to be unfrozen for AgentSpend. SDK validate.ts:71; validator :469–470.
- Signer: the logical check matches, but the LangChain producer supplies an asserted policy signer rather than its actual signer identity—Finding 12.
- Expiry: both require a bounded interval before expiry; requested-versus-serialized upper-bound quantisation is Finding 11.
- Lower bound: inspection requires a finite lower bound; the validator extracts a finite lower bound. SDK validate.ts:85–86; validator :295–297.
- Mint/burn: inspection rejects mintsAssets; validator requires is_zero(tx.mint). The builder’s agent path adds no mint.
- Spend definition: SDK sums all requested payments; validator excludes agent-key outputs—Finding 9.
- Positivity: SDK checks positive aggregate and positive individual payments. Validator explicitly checks aggregate spend>0; it does not impose that per-payment rule itself. Ledger output constraints still apply; this is not a negative-output spending path.
- Per-transaction cap: both compare their calculated aggregate against max_tx. Their aggregate differs in Finding 9.
- Destinations: SDK checks a supplied hash; validator checks actual key-versus-script credential and hash. Finding 13 covers the unbound direct SDK representation.
- Assets: SDK applies allowedAssetPolicies; validator unconditionally enforces ADA-only external outputs—Finding 10.
- Nonce: SDK expects old+1 and builder writes the computed next state; validator requires exactly old+1.
- Window and cooldown: matching arithmetic quoted above.
- State continuation fields: inspection computes them rather than inspecting serialized output data. The builder encodes that computed state; validator independently checks owner, frozen, nonce, last spend, window start and window spend at sentinel.ak:467–477.
- Input/output cardinality and value conservation: not expressible in SpendProposal. The builder creates one funds input, one state input and their continuations; the validator checks cardinality and conservation independently.
- Redeemer coupling: absent from SpendProposal, but buildAgentSpendTx sets AgentSpend on both inputs, and the fixed validator checks the state input’s redeemer.
- Numeric decoding: SDK datum decoding rejects times/nonces outside JavaScript’s safe-integer range at datum.ts:58–63; Aiken fields are Int. This is a supported-representation limitation rather than silent rounding.

For a window-only rejection, the model sees a specific SDK-stage reason. With windowSpend=18,000,000, max_window=20,000,000 and a 5,000,000 proposal below max_tx, validate.ts:124–127 produces:

    window spend 23000000 lovelace exceeds max_window_spending 20000000

The tool returns stage and reasons at sentinel-tool.ts:148–153. It supplies no structured retry-after value; the model must interpret the reason. No automatic smaller-payment retry exists in that execution path.


CLI success/failure reporting inventory

Common transaction helper — packages/cli/src/tx.ts:217–275:

- Preview prints “— transaction preview —”, the command’s summary lines, tx hash and tx byte count.
- Without --yes it prints:

    dry run — NOT signed, NOT submitted. Re-run with --yes to submit.

  It returns null, and the main CLI returns normally.

- After a successful submit response it prints:

    console.log(`submitted: ${submitted}`);
    console.log(`explorer: https://preprod.cardanoscan.io/transaction/${submitted}`);

- After confirmation it prints:

    console.log(`confirmed: ${submitted}`);

- After ordinary confirmation timeout it prints:

    not confirmed within 180s — check `sentinel wallet status` later.

  It returns confirmed=false normally. Main-CLI transaction commands consequently exit 0 on this unresolved path; this is the already known R4-06 outcome gap.

- Signing/submission exceptions enter the same catch. If the 60-second confirmation rescue fails, the helper records rejectedChainKind and rethrows. The known R4-01/R4-02 implications are excluded.
- Top-level failures print and exit at cli.ts:65–67 and 690–691:

    console.error(`error: ${message}`);
    process.exit(1);

Command-specific behaviour:

- init: prints “initialised. Config written (mode 0600, addresses only).”, addresses and provider. This confirms local configuration storage, not chain initialisation. Invalid required arguments/provider/policy ID call fail.
- wallet create: previews mint/policy/state locations, agent, caps and expiry. It additionally prints “wallet created and config saved.” for any non-null submission result, including confirmed=false—Finding 7.
- wallet fund: previews amount and WalletFunds datum owner, then relies on common reporting. No additional completion assertion follows.
- agent spend: previews payment, total spend, next nonce/window spend and validity. Builder exceptions inside its try append spend_rejected_sdk and are rethrown. Earlier lookup/key/address failures reach the top-level failure handler. It ignores the returned confirmed boolean.
- freeze/unfreeze: previews the requested action and next frozen/nonce values. Wallet-specific events are appended only when submitted.confirmed is true. A correctly confirmed transaction can still affect a decoy—Finding 1.
- recover: previews the recovery amount, UTXO count and owner destination. wallet_recovered is appended only after confirmed=true. Missing policy/state/funds or builder failures exit 1; the unnecessary policy dependency is Finding 4.
- policy update/revoke: previews operation, old/new agent, caps, expiry and destination count. Events are appended only after confirmed=true. A mixed config can target another wallet—Finding 2.
- wallet status: prints formatStatus and exits normally even when the rendered state/policy is “NOT FOUND” or “FAIL CLOSED”. Provider exceptions fail. Mixed-wallet status is covered by Finding 2.
- policy show: fails if no decoded policy exists; otherwise prints its fields. It does not establish address/NFT pairing.
- history: prints counters, spend, last spend, frozen and policy version. Read/replay exceptions are suppressed as described in Finding 6.

LangChain runner — packages/agent-langchain/src/run.ts:

- Setup prints “[SUBMITTED] …” and “[CONFIRMED] …” for each awaited subtransaction at :80–82.
- “Setup complete. State saved to .demo-state.json …” is printed only after setup and both funding calls return at :152–191.
- Escaping exceptions print “FAILED: …” and exit 1 at :279–282.
- A structured spend refusal does not escape as an exception, so spend exits 0—Finding 8.
- Live executeSentinelSpend waits for confirmSpend before returning ok=true at sentinel-tool.ts:126–145. I found no unconditional live success return immediately after submission.
- Its confirmation-timeout catch can return rejected=true after a successful submit. I treat that as additional exposure of the excluded unresolved-outcome family, rather than counting it as a new submission finding.


Defences that held

- A decoy without the State NFT cannot authorise AgentSpend in the fixed source: contracts/validators/sentinel.ak:355–357 and 426–428.
- A genuine state continuation must retain the State NFT: contracts/validators/sentinel.ak:371–374 and 438–440.
- Mixed AgentSpend/OwnerFreeze accounting is blocked by the state redeemer lock and no_funds_spent: contracts/validators/sentinel.ak:359–363 and 517–519.
- Freeze/unfreeze preserves full state value, including the NFT: contracts/validators/sentinel.ak:531–534.
- SDK spend and freeze builders forward non-lovelace state assets: packages/sdk/src/txbuild.ts:334–342 and 399–406.
- Window rollover uses the same >= boundary and anchors the new window at the same lower bound: packages/sdk/src/validate.ts:36–51; contracts/validators/sentinel.ak:460–462.
- Cooldown uses the same last==0 exception and lower-bound comparison: packages/sdk/src/validate.ts:118; contracts/validators/sentinel.ak:464.
- The model-facing tool derives recipientPkh from input.to before constructing the payment: packages/agent-langchain/src/sentinel-tool.ts:96–104.
- The main CLI verifies its actual agent key against the policy: packages/cli/src/cli.ts:385–387.
- Over-max_tx and over-window proposals are rejected before signing on the normal tool path: packages/agent-langchain/src/adapter.ts:185–189; sentinel-tool.ts:110–111.
- Memo is not forwarded into payment outputs or either datum: packages/agent-langchain/src/adapter.ts:154–166 and 192–210; packages/sdk/src/txbuild.ts:294–296 and 319–342.
- Submission retries reuse the identical signed transaction string: packages/sdk/src/submit.ts:44–59.
- Persistent throwing UTXO reads surface an error instead of an empty result: packages/sdk/src/fetch.ts:43–52.
- A submitted-only event does not increase confirmed spend accounting: packages/monitor/src/index.ts:94–101.
- Recovery does not clear genuine frozen state; it does not consume the state input: packages/sdk/src/txbuild.ts:439–457; contracts/validators/sentinel.ak:560–581.
