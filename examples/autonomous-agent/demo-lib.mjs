/**
 * Sentinel demo helpers: live chain reads + dry-run fixtures.
 * (Plain JS so the demo runs with plain `node`, no ts-node needed.)
 */
import { MeshWallet } from "@meshsdk/core";
import { decodePolicyDatum, decodeSentinelDatum } from "@sentinel-wallet/sdk";

export function lovelaceOf(utxo) {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : 0n;
}

export function pickUtxo(utxos, minLovelace, label) {
  const candidates = utxos
    .filter((u) => u.output.amount.length === 1 && lovelaceOf(u) >= minLovelace)
    .sort((a, b) => Number(lovelaceOf(b) - lovelaceOf(a)));
  if (candidates.length === 0) {
    throw new Error(`no suitable ${label} UTXO: need ADA-only >= ${minLovelace} lovelace`);
  }
  return candidates[0];
}

export async function findPolicyUtxo(provider, config) {
  const utxos = await provider.fetchAddressUTxOs(config.policyAddress);
  const nftUnit = `${config.policyNft.policyId}${config.policyNft.assetNameHex}`;
  for (const utxo of utxos) {
    const hasNft = utxo.output.amount.some((a) => a.unit === nftUnit && BigInt(a.quantity) === 1n);
    if (!hasNft) continue;
    const cbor = utxo.output.plutusData ?? null;
    if (!cbor) throw new Error("policy NFT UTXO has no inline datum");
    return { utxo, policy: decodePolicyDatum(cbor) };
  }
  throw new Error("policy NFT UTXO not found");
}

export async function findSentinelUtxos(provider, config) {
  const utxos = await provider.fetchAddressUTxOs(config.sentinelAddress);
  const walletUtxos = [];
  let stateUtxo = null;
  let state = null;
  for (const utxo of utxos) {
    const cbor = utxo.output.plutusData ?? null;
    if (!cbor) continue;
    let decoded;
    try {
      decoded = decodeSentinelDatum(cbor);
    } catch {
      continue;
    }
    if (decoded.kind === "WalletFunds") walletUtxos.push(utxo);
    else {
      stateUtxo = utxo;
      state = decoded.state;
    }
  }
  if (!stateUtxo || !state) throw new Error("spending-state UTXO not found");
  return { walletUtxos, stateUtxo, state };
}

// ------------------------------------------------------------ dry-run fixtures
const TEST_MNEMONIC = [
  "abandon", "abandon", "abandon", "abandon", "abandon", "abandon",
  "abandon", "abandon", "abandon", "abandon", "abandon", "about",
];
const POLICY_ID = "aa".repeat(28);
const NAME_HEX = "53454e54494e454c";
const SENTINEL_ADDRESS = "addr_test1wph70pxjss6a7xg7e44as26nslv66e7nhcw88fn097z2l5s7xz38y"; // policy "aa"*28 / "SENTINEL", re-derived after the RT08-F1/F3/F4 fix

let cachedAddresses = null;
async function testAddresses() {
  if (cachedAddresses) return cachedAddresses;
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: TEST_MNEMONIC } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  cachedAddresses = { agentAddress: address, ownerAddress: address };
  return cachedAddresses;
}

function utxo(txHash, outputIndex, address, amount) {
  return { input: { txHash, outputIndex }, output: { address, amount } };
}

export function dryRunConfig() {
  return {
    network: "Preprod",
    sentinelAddress: SENTINEL_ADDRESS,
    policyAddress: "addr_test1qz-placeholder",
    policyNft: { policyId: POLICY_ID, assetNameHex: NAME_HEX },
  };
}

export function dryRunPolicy() {
  return {
    ownerPkh: "aa".repeat(28),
    agentPkh: "11".repeat(28),
    maxTxLovelace: 5_000_000n,
    maxWindowSpending: 20_000_000n,
    allowedDestinations: ["bb".repeat(28)],
    allowedAssetPolicies: [],
    agentExpiryMs: 1_799_999_999_000,
    cooldownMs: 3_600_000,
    windowMs: 432_000_000,
    policyVersion: 1,
  };
}

export function dryRunState() {
  return {
    ownerPkh: "aa".repeat(28),
    lastSpendMs: 0,
    windowStartMs: 1_764_000_000_000,
    windowSpend: 0n,
    nonce: 0,
    frozen: false,
  };
}

export async function dryRunRefs() {
  const { agentAddress, ownerAddress } = await testAddresses();
  const lovelace = (n) => [{ unit: "lovelace", quantity: String(n) }];
  return {
    agentAddress,
    ownerAddress,
    walletUtxo: utxo("01".repeat(32), 0, SENTINEL_ADDRESS, lovelace(10_000_000)),
    stateUtxo: utxo("02".repeat(32), 0, SENTINEL_ADDRESS, lovelace(2_000_000)),
    policyUtxo: utxo("03".repeat(32), 0, ownerAddress, [
      ...lovelace(2_000_000),
      { unit: `${POLICY_ID}${NAME_HEX}`, quantity: "1" },
    ]),
    seedUtxo: utxo("bb".repeat(32), 0, ownerAddress, lovelace(10_000_000)),
    collateralUtxo: utxo("04".repeat(32), 0, agentAddress, lovelace(5_000_000)),
    payerUtxos: [
      utxo("05".repeat(32), 0, agentAddress, lovelace(10_000_000)),
      utxo("06".repeat(32), 0, agentAddress, lovelace(10_000_000)),
    ],
  };
}
