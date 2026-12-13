#!/usr/bin/env node
/** Collateral root-cause test #2: is InsufficientCollateral caused by a
 *  STALE/SPENT collateral UTXO? Builds a spend against run-2 wallet A with
 *  a DELIBERATELY spent collateral UTXO (64d5a910aa63ddd8…#3, consumed as a
 *  fee input by the confirmed spend df72eb79…) while all other inputs are
 *  fresh. If the ledger returns InsufficientCollateral +
 *  IncorrectTotalCollateralField with a huge DeltaCoin and Coin ~751k —
 *  the exact launch-3/4 signature — the launch failures are stale-read /
 *  contention artefacts, not a builder bug. */
import { readFileSync } from "node:fs";
import {
  KoiosProvider, MeshWallet, resolvePaymentKeyHash,
} from "@meshsdk/core";
import {
  buildAgentSpendTx, decodePolicyDatum, decodeSentinelDatum,
  loadBlueprint, retryingFetcher, submitTxWithRetry,
} from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(`${ROOT}.demo-keys/agent.mnemonic`, "utf8").trim();
const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const shortErr = (e) => (typeof e === "string" ? e : ((e instanceof Error ? e.message : String(e)) || "")).replace(/\s+/g, " ").slice(0, 800);
const lovelaceOf = (u) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
async function loadWallet(mnemonic) {
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: mnemonic.split(/\s+/) } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, pkh: resolvePaymentKeyHash(address) };
}
const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);
const config = { network: "Preprod", sentinelAddress: "addr_test1wzrlfn03ufy5pnrfjj0m4ypfr6axwmhwesjltr5lr8ur67q94xge2", policyAddress: owner.address, policyNft: { policyId: "f073d2fe896b0670118eea4ac8a7aa6e24927fd6cdf73c95556c9086", assetNameHex: "53454e54494e454c" } };
const wutxos = await provider.fetchAddressUTxOs(config.sentinelAddress);
const states = [], funds = [];
for (const u of wutxos) {
  if (!u.output.plutusData) continue;
  const d = decodeSentinelDatum(u.output.plutusData);
  if (d.kind === "SpendState") states.push({ utxo: u, state: d.state }); else funds.push(u);
}
const policyUtxos = await provider.fetchAddressUTxOs(owner.address);
const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
const pUtxo = policyUtxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit));
const snap = { state: states[0].state, utxo: states[0].utxo, walletUtxos: funds, policyUtxo: pUtxo, policy: decodePolicyDatum(pUtxo.output.plutusData) };
console.log("run2-A state: nonce", snap.state.nonce, "windowSpend", snap.state.windowSpend.toString());
// Spent collateral: 64d5a910aa63ddd8…#3 (9,498,980 lovelace, agent address).
// Consumed by the confirmed spend df72eb79… — definitely spent.
const spentCollateral = {
  input: { txHash: "64d5a910aa63ddd831e6bad1f73e43fd55c04d6e5ff3a6e05d3aef522722eb43", outputIndex: 3 },
  output: { address: agent.address, amount: [{ unit: "lovelace", quantity: "9498980" }] },
};
const agentUtxos = await provider.fetchAddressUTxOs(agent.address);
const freshPayers = agentUtxos.filter((u) => !(u.input.txHash === spentCollateral.input.txHash && u.input.outputIndex === 3));
console.log("agent UTXOs now:", agentUtxos.length, "— spent collateral present?", agentUtxos.some((u) => u.input.txHash === spentCollateral.input.txHash));
const now = Date.now();
const { txHex } = await buildAgentSpendTx(
  {
    config, blueprint, policy: snap.policy, state: snap.state,
    refs: { walletUtxo: funds[0], stateUtxo: states[0].utxo, policyUtxo: pUtxo, collateralUtxo: spentCollateral, payerUtxos: freshPayers },
    payments: [{ address: owner.address, recipientPkh: owner.pkh, lovelace: 1_000_000n }],
    agentAddress: agent.address, validityLowerMs: now, validityUpperMs: now + 600_000,
  },
  { fetcher: provider },
);
console.log("built with spent collateral OK");
try {
  const signed = await agent.wallet.signTx(txHex, true);
  const hash = await submitTxWithRetry(provider, signed);
  console.log("UNEXPECTED: spent-collateral spend SUBMITTED:", hash);
} catch (e) {
  console.log("SPEND FAILED (expected if stale-collateral theory holds):", shortErr(e));
}
