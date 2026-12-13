#!/usr/bin/env node
// RT-07 follow-up sweep: the first agent sweep only moved ONE 5M UTXO
// (Mesh coin selection with no explicit output picks the minimum needed
// to cover the fee). This one sets an explicit output for (total - buffer)
// so Mesh must select ALL agent UTXOs; the rest returns as change.
import { readFileSync } from "node:fs";
import { KoiosProvider, MeshTxBuilder, MeshWallet } from "@meshsdk/core";
import { retryingFetcher, submitTxWithRetry } from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(`${ROOT}security/stress/.rt07-agent.mnemonic`, "utf8").trim();
const provider = retryingFetcher(new KoiosProvider("preprod"));

async function loadWallet(mnemonic) {
  const wallet = new MeshWallet({
    networkId: 0, fetcher: provider, submitter: provider,
    key: { type: "mnemonic", words: mnemonic.split(/\s+/) },
  });
  await wallet.init();
  return { wallet, address: await wallet.getChangeAddress() };
}
const lovelaceOf = (u) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);
const utxos = await provider.fetchAddressUTxOs(agent.address);
const total = utxos.reduce((s, u) => s + lovelaceOf(u), 0n);
console.log(`agent UTXOs: ${utxos.length}, total ${total}`);
if (utxos.length === 0) { console.log("nothing to sweep"); process.exit(0); }
const out = total - 1_500_000n;
const txHex = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
  .txOut(owner.address, [{ unit: "lovelace", quantity: out.toString() }])
  .changeAddress(owner.address)
  .selectUtxosFrom(utxos)
  .complete();
const signed = await agent.wallet.signTx(txHex, true);
const hash = await submitTxWithRetry(provider, signed);
console.log(`sweep2 tx: ${hash} (output ${out} + change to owner)`);
