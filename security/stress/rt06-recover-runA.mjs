#!/usr/bin/env node
/**
 * RT-06 Run A recovery — Run A was killed by a runtime restart before
 * cleanup. Recovers all 7 Run A wallets (L1a–L1d, L2a–L2c) via owner-signed
 * recovery. Each wallet is located from its setup tx (Koios tx_utxos):
 * the state UTXO output (2M, no assets, no stake addr) gives the sentinel
 * address; the NFT output gives the policyId.
 * Run AFTER the L2c finish script completes (it must not race the L2c spend).
 */
import { readFileSync, appendFileSync } from "node:fs";
import { KoiosProvider, MeshWallet, resolvePaymentKeyHash } from "@meshsdk/core";
import {
  buildRecoverTx,
  decodePolicyDatum,
  decodeSentinelDatum,
  loadBlueprint,
  retryingFetcher,
  submitTxWithRetry,
} from "@sentinel-wallet/sdk";

const ROOT = new URL("../..", import.meta.url).pathname;
const LOG = `${ROOT}security/stress/rt06-recover-runA.log`;
function log(m) {
  const l = `[${new Date().toISOString()}] ${m}`;
  console.log(l);
  appendFileSync(LOG, l + "\n");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SETUPS = {
  L1a: "7b12fbcbee2e982b8ac8fbc32e4eee22f71a588cfa95059aa0908f2817254009",
  L1b: "2ec72b1d53d5882c37d5e039383224d3c6f2941487d59ad8d960c68698151079",
  L1c: "8b9b4621726c89088520d78acfe73b2a48ca49f730328d13c669fccd17af403a",
  L1d: "3984486ab2faaafcde8e4ecb229d5cac55ebc5fada03738ee0ecf91e64cad25a",
  L2a: "f405a01526ce67c8b6ea1dec2db7cb67e526ddf917998a3dd375f9efd52ebb33",
  L2b: "c826232c34f989b84cc4e72367898a9e0817e0dc0dd59ab401b600b0cad08cd2",
  L2c: "9463f5f584523a1023d9364586cbee9d31737e12f37ae190c3445a501e3da1db",
};

const OWNER_MN = readFileSync(`${ROOT}.demo-keys/owner.mnemonic`, "utf8").trim();
const provider = retryingFetcher(new KoiosProvider("preprod"));
const blueprint = loadBlueprint(`${ROOT}contracts/plutus.json`);

async function loadWallet(mn) {
  const w = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: mn.split(/\s+/) } });
  await w.init();
  const a = await w.getChangeAddress();
  return { wallet: w, address: a, pkh: resolvePaymentKeyHash(a) };
}
function lovelaceOf(u) {
  return BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}
async function fetchTxOutputs(hash) {
  const res = await fetch("https://preprod.koios.rest/api/v1/tx_utxos", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ _tx_hashes: [hash] }),
  });
  const data = await res.json();
  return data[0];
}
async function checkOnChain(hash) {
  try { const info = await provider.fetchTxInfo(hash); return !!info; } catch { return false; }
}

const owner = await loadWallet(OWNER_MN);
let totalRecovered = 0n;
for (const [tag, setupHash] of Object.entries(SETUPS)) {
  try {
    const tx = await fetchTxOutputs(setupHash);
    const policyOut = tx.outputs.find((o) => (o.asset_list ?? []).some((a) => a.asset_name === "53454e54494e454c"));
    const policyId = policyOut.asset_list.find((a) => a.asset_name === "53454e54494e454c").policy_id;
    const stateOut = tx.outputs.find((o) => o.value === "2000000" && (o.asset_list ?? []).length === 0 && !o.stake_addr);
    const sentinelAddress = stateOut.payment_addr.bech32;
    const config = { network: "Preprod", sentinelAddress, policyAddress: owner.address, policyNft: { policyId, assetNameHex: "53454e54494e454c" } };
    log(`${tag}: sentinel ${sentinelAddress} policy ${policyId.slice(0, 12)}…`);
    let done = false;
    for (let attempt = 1; attempt <= 3 && !done; attempt++) {
      try {
        const utxos = await provider.fetchAddressUTxOs(sentinelAddress);
        let stateUtxo = null, state = null;
        const walletUtxos = [];
        for (const u of utxos) {
          if (!u.output.plutusData) continue;
          const d = decodeSentinelDatum(u.output.plutusData);
          if (d.kind === "SpendState") { stateUtxo = u; state = d.state; } else walletUtxos.push(u);
        }
        if (walletUtxos.length === 0) {
          log(`${tag}: no funds left (state nonce ${state?.nonce} frozen ${state?.frozen}) — nothing to recover`);
          done = true;
          break;
        }
        const pUtxos = await provider.fetchAddressUTxOs(owner.address);
        const nftUnit = `${policyId}53454e54494e454c`;
        const policyUtxo = pUtxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit));
        const policy = decodePolicyDatum(policyUtxo.output.plutusData);
        const ownerUtxos = await provider.fetchAddressUTxOs(owner.address);
        const collateral = ownerUtxos.filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= 5_000_000n).sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)))[0];
        const { txHex, recoveredLovelace } = await buildRecoverTx(
          { config, blueprint, policy, walletUtxos, collateralUtxo: collateral, ownerUtxos, ownerAddress: owner.address },
          { fetcher: provider },
        );
        const signed = await owner.wallet.signTx(txHex, true);
        const hash = await submitTxWithRetry(provider, signed);
        let confirmed = false;
        for (let i = 0; i < 18; i++) {
          if (await checkOnChain(hash)) { confirmed = true; break; }
          await sleep(10_000);
        }
        if (!confirmed) throw new Error(`recovery ${hash} not confirmed in 180s`);
        totalRecovered += BigInt(recoveredLovelace);
        log(`${tag}: RECOVERED ${recoveredLovelace} lovelace — ${hash} (state nonce ${state.nonce} frozen ${state.frozen} left behind)`);
        done = true;
      } catch (e) {
        const msg = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);
        log(`${tag} recovery attempt ${attempt} failed: ${msg}`);
        if (attempt < 3) await sleep(90_000);
      }
    }
    if (!done) log(`${tag}: RECOVERY FAILED after 3 attempts — funds remain, recover manually`);
  } catch (e) {
    log(`${tag}: FATAL ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
  }
}
// Sweep the Run A agent's remaining pool back to the owner.
try {
  const AGENT_MN = readFileSync(`${ROOT}security/stress/.rt06-agent.mnemonic`, "utf8").trim();
  const agent = await loadWallet(AGENT_MN);
  const au = await provider.fetchAddressUTxOs(agent.address);
  const total = au.reduce((s, u) => s + lovelaceOf(u), 0n);
  if (total > 2_000_000n) {
    const { MeshTxBuilder } = await import("@meshsdk/core");
    const sweepTx = await new MeshTxBuilder({ fetcher: provider, network: "preprod" })
      .txOut(owner.address, [{ unit: "lovelace", quantity: String(total - 2_000_000n) }])
      .changeAddress(agent.address)
      .selectUtxosFrom(au)
      .complete();
    const signed = await agent.wallet.signTx(sweepTx, true);
    const hash = await submitTxWithRetry(provider, signed);
    let confirmed = false;
    for (let i = 0; i < 18; i++) {
      if (await checkOnChain(hash)) { confirmed = true; break; }
      await sleep(10_000);
    }
    log(`agent sweep: ${total - 2_000_000n} lovelace to owner — ${hash} (confirmed: ${confirmed})`);
    if (confirmed) totalRecovered += total - 2_000_000n;
  } else {
    log(`agent sweep: only ${total} lovelace left, skipping`);
  }
} catch (e) {
  log(`agent sweep FAILED: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
}
log(`Run A recovery done — total recovered ${totalRecovered} lovelace`);
