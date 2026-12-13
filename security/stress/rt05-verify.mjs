// Independent read-back for RED TEAM 05 — NOT the harness's readState.
// Fetches each sentinel address's UTXOs via raw Koios Preprod REST,
// resolves datum hashes via /datum_info, decodes with the SDK's
// decodeSentinelDatum (different fetch path + time from the harness).
// Usage: node security/stress/rt05-verify.mjs
import fs from "node:fs";

const KOIOS = "https://preprod.koios.rest/api/v1";
const LOG = "security/stress/rt05-log-2026-11-30.jsonl";

async function post(path, body) {
  const r = await fetch(`${KOIOS}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${path} HTTP ${r.status}`);
  return r.json();
}

const { decodeSentinelDatum } = await import("@sentinel-wallet/sdk");

const wallets = {};
for (const line of fs.readFileSync(LOG, "utf8").split("\n")) {
  if (!line.trim()) continue;
  const e = JSON.parse(line);
  if (e.sentinelAddress) wallets[e.tag] = { sentinel: e.sentinelAddress, policyId: e.policyId, setupTx: e.setupHash };
}

console.log(`wallets found: ${Object.keys(wallets).join(", ")}`);
for (const [tag, w] of Object.entries(wallets)) {
  const utxos = await post("/address_utxos", { _addresses: [w.sentinel] });
  const hashes = [...new Set(utxos.map((u) => u.datum_hash).filter(Boolean))];
  const datums = {};
  for (let i = 0; i < hashes.length; i += 50) {
    for (const d of await post("/datum_info", { _datum_hashes: hashes.slice(i, i + 50) })) {
      datums[d.datum_hash] = d.bytes;
    }
  }
  let funds = 0, fundsLovelace = 0n, states = [], odd = 0, oddLovelace = 0n;
  for (const u of utxos) {
    const lovelace = BigInt(u.value);
    const cbor = u.inline_datum || datums[u.datum_hash];
    if (!cbor) { odd++; oddLovelace += lovelace; continue; }
    let datum = null;
    try { datum = decodeSentinelDatum(cbor); } catch { datum = null; }
    if (!datum) { odd++; oddLovelace += lovelace; continue; }
    if (datum.kind === "WalletFunds") { funds++; fundsLovelace += lovelace; }
    else if (datum.kind === "SpendState") {
      states.push({ ref: `${u.tx_hash.slice(0, 8)}#${u.tx_index}`, lovelace: lovelace.toString(), nonce: datum.state.nonce, frozen: datum.state.frozen });
    } else { odd++; oddLovelace += lovelace; }
  }
  console.log(`${tag} funds=${funds} (${fundsLovelace} lovelace) states=${JSON.stringify(states)} odd=${odd} (${oddLovelace} lovelace)`);
}

// Spot-check key tx hashes via tx_info (empty [] = never landed).
const CHECK = {
  "S2 spend W1": "cda97aba501f30870b479d79a2c0c48e825119afefe5afa4d63870834ac0e719",
  "S2 recover W1": "6481cf7d9cfbde8b52ee186e526f2be4885f9b3e0d9a068822a94459f4aeca51",
  "S3 freeze W1": "65a3fc13fd14a2e1be1ee7548a42f62d9a42e9fbe588327f14871cd89f62af16",
  "S3 recover-while-frozen W1": "40757a05c07ec5682cef4d9cf2f7c4ea3a87496971b6023649cb6897eb09b1a2",
  "S6 recover-after-revoke W2": "45e9f70be244541558217ec7b03d718c7dd25b5d3add21b7a2f7ecab82873d93",
  "S8a recover-both W3": "2fb516a181c83d043e24f08ad8d14a63c0857af0872c0f58aa61d7ee0d997f66",
  "S9 recover2 W4": "67d7711d54bb18975fe8ee47d9f6dc9dbe38fd5e7b8e8e5681d402ef3dec6677",
  "S11a stale-recover W8": "6f0a7893671104229df1e2f6cb04dd841510abc9bfd219c3f288f3fd7b9aede3",
  "S11b spend W8 (funds consumed before stale recover)": "cc1e9aa48bb0014be6f1e442123e60b98a2ce510e3ff7ffd41c5acd672b7da84",
  "S13b killed-recover W13 (expect NOT ON CHAIN)": "87d35d3dd634cd36197edb113887f024af95f62c77e5161eaa48a2757594edd0",
  "S14 recover #1 W13": "cf2dd061ecaca927238b4a064fe5a620211792f72098ec0289ef6bcadd0a130b",
  "S13a recover W13": "c34500724992ca64b635261af7b66075332ccd32eaf573e49b48cb8cf481ae90",
  "S5c freeze-after-revoke W9": "3ac1852dd54a8dd9d1b6688cc08ea6b450599c15a1d24f2f186f250ca64b0d7e",
  "S12-cleanup W12": "91ba7163134a967308f9b88a97b50f5b4849418119d41846d464c45378c19412",
  "S13b killed-recover W14": "92450cc25b52f9bc5f78e95d0c463a1dbc8ed118d1c2379ac82179b1c62fc042",
};
for (const [label, hash] of Object.entries(CHECK)) {
  const info = await post("/tx_info", { _tx_hashes: [hash] });
  console.log(`${label}: ${info.length ? `ON CHAIN (block ${info[0].block_height}, fee ${info[0].fee})` : "NOT ON CHAIN"}`);
}
