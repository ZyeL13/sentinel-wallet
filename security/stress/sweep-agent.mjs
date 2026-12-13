#!/usr/bin/env node
/** Sweep a saved agent's remaining UTXOs back to the owner.
 *  Usage: node sweep-agent.mjs <mnemonic-file>  (0600 file, e.g.
 *  security/stress/.s1-agent.mnemonic). Sends total - 2 tADA buffer
 *  (fee + min-change) to the owner, change stays with the agent. */
import { readFileSync } from "node:fs";
import { KoiosProvider, MeshTxBuilder, MeshWallet, resolvePaymentKeyHash, awaitTransactionConfirmation } from "@meshsdk/core";
import { retryingFetcher, submitTxWithRetry } from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const AGENT_MN = readFileSync(process.argv[2], "utf8").trim();
const provider = retryingFetcher(new KoiosProvider("preprod"));
const lovelaceOf = (u) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
async function loadWallet(mnemonic) {
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: mnemonic.split(/\s+/) } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, pkh: resolvePaymentKeyHash(address) };
}
const owner = await loadWallet(OWNER_MN);
const agent = await loadWallet(AGENT_MN);
const utxos = await provider.fetchAddressUTxOs(agent.address);
const total = utxos.reduce((s, u) => s + lovelaceOf(u), 0n);
console.log(`agent ${agent.address}: ${utxos.length} UTXOs, total ${total} lovelace`);
if (total <= 2_000_000n) { console.log("nothing worth sweeping"); process.exit(0); }
for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    const fresh = await provider.fetchAddressUTxOs(agent.address);
    const freshTotal = fresh.reduce((s, u) => s + lovelaceOf(u), 0n);
    const tx = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
      .txOut(owner.address, [{ unit: "lovelace", quantity: String(freshTotal - 2_000_000n) }])
      .changeAddress(agent.address)
      .selectUtxosFrom(fresh)
      .complete();
    const signed = await agent.wallet.signTx(tx, true);
    const hash = await submitTxWithRetry(provider, signed);
    await awaitTransactionConfirmation(provider, hash, { timeoutMs: 180_000 });
    console.log(`swept ${freshTotal - 2_000_000n} lovelace to owner: ${hash}`);
    process.exit(0);
  } catch (e) {
    console.log(`sweep attempt ${attempt} failed: ${(typeof e === "string" ? e : e.message ?? String(e)).slice(0, 200)}`);
    if (attempt < 3) await new Promise((r) => setTimeout(r, 90_000));
  }
}
console.log("sweep FAILED after 3 attempts");
process.exit(1);
