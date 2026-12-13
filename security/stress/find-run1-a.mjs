#!/usr/bin/env node
/** Find run-1 wallet A (setup e0b45afd…, funding 30a46f53…, ~16:19 WIB 30 Nov):
 *  enumerate every SENTINEL policy UTXO at the owner address, derive each
 *  sentinel address, and report the one holding exactly 100 tADA with a
 *  nonce-0 state (run-1 A never spent before the first harness died). */
import { readFileSync } from "node:fs";
import { KoiosProvider, MeshWallet, resolvePaymentKeyHash } from "@meshsdk/core";
import { decodeSentinelDatum, loadBlueprint, retryingFetcher, sentinelScript } from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);
const owner = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: OWNER_MN.split(/\s+/) } });
await owner.init();
const ownerAddress = await owner.getChangeAddress();
function lovelaceOf(u) { return BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"); }

const utxos = await provider.fetchAddressUTxOs(ownerAddress);
const policies = [];
for (const u of utxos) {
  for (const a of u.output.amount) {
    if (a.unit.endsWith("53454e54494e454c")) {
      const pid = a.unit.slice(0, -16);
      let datum = null;
      if (u.output.plutusData) { try { datum = decodeSentinelDatum(u.output.plutusData); } catch {} }
      policies.push({ pid, datum });
    }
  }
}
console.log(`policy UTXOs at owner: ${policies.length}`);
for (const { pid, datum } of policies) {
  let addr = null;
  try { addr = sentinelScript(blueprint, pid, "53454e54494e454c").address; } catch { continue; }
  const wutxos = await provider.fetchAddressUTxOs(addr);
  let funds = 0n, state = null;
  for (const u of wutxos) {
    if (!u.output.plutusData) { funds += lovelaceOf(u); continue; }
    try { const d = decodeSentinelDatum(u.output.plutusData); if (d.kind === "SpendState") state = d.state; else funds += lovelaceOf(u); } catch {}
  }
  const pol = datum?.kind === "PolicyDatum" ? datum.policy : null;
  console.log(JSON.stringify({
    pid: pid.slice(0, 12) + "…", addr, funds: funds.toString(),
    nonce: state?.nonce ?? null, windowSpend: state?.windowSpend?.toString() ?? null,
    maxWindow: pol?.maxWindow?.toString() ?? null, expiry: pol?.expiryMs ?? null,
    agentPkh: pol?.agentPkh?.slice(0, 12) ?? null,
  }));
}
