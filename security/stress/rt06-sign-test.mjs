#!/usr/bin/env node
/** Offline test: does MeshWallet.signTx preserve an existing signature when
 *  a second wallet signs the same tx (partial-sign chaining)? Builds a plain
 *  owner -> agent transfer (no script inputs, no chain interaction) and
 *  counts the vkey witnesses in the final CBOR. */
import { readFileSync } from "node:fs";
import { KoiosProvider, MeshTxBuilder, MeshWallet, resolvePaymentKeyHash } from "@meshsdk/core";
import { retryingFetcher } from "@sentinel-wallet/sdk";
import cbor from "cbor";

const ROOT = new URL("../..", import.meta.url).pathname;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(`${ROOT}security/stress/.s1-agent.mnemonic`, "utf8").trim();
const provider = retryingFetcher(new KoiosProvider("preprod"));
async function loadWallet(mnemonic) {
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: mnemonic.split(/\s+/) } });
  await wallet.init();
  return { wallet, address: await wallet.getChangeAddress(), pkh: resolvePaymentKeyHash(await wallet.getChangeAddress()) };
}
const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);
const utxos = await provider.fetchAddressUTxOs(owner.address);
const u = utxos.find((x) => x.output.amount.length === 1 && BigInt(x.output.amount[0].quantity) >= 5_000_000n);
const txHex = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
  .txOut(agent.address, [{ unit: "lovelace", quantity: "1000000" }])
  .changeAddress(owner.address)
  .selectUtxosFrom([u])
  .complete();
const s1 = await owner.wallet.signTx(txHex, true);
const s2 = await agent.wallet.signTx(s1, true);
function countVkeyWitnesses(hex) {
  const decoded = cbor.decode(Buffer.from(hex, "hex"));
  // Transaction = [body, witness_set, valid, auxiliary_data]; witness set is a map, key 0 = vkey witnesses (a set of [vkey, sig]).
  const witnesses = decoded[1];
  const vkeys = witnesses instanceof Map ? witnesses.get(0) : witnesses?.[0];
  return vkeys ? vkeys.size ?? vkeys.length ?? -1 : 0;
}
console.log("after owner sign:", countVkeyWitnesses(s1), "witness(es)");
console.log("after agent sign:", countVkeyWitnesses(s2), "witness(es)");
console.log(countVkeyWitnesses(s2) === 2 ? "CHAINING WORKS — both signatures present" : "CHAINING FAILED — second sign dropped the first");
