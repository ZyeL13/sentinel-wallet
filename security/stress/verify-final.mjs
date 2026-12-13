#!/usr/bin/env node
/** Independent final-state verification for RT-02 launch 4 + orphan wallets.
 *  Read-only. Prints per-wallet state (nonce, windowSpend, frozen, funds)
 *  and on-chain status of key hashes. */
import { KoiosProvider } from "@meshsdk/core";
import { decodeSentinelDatum, retryingFetcher } from "@sentinel-wallet/sdk";
import { readFileSync } from "node:fs";

const provider = retryingFetcher(new KoiosProvider("preprod"));
function lovelaceOf(u) { return BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"); }
async function onChain(hash) {
  try { const info = await provider.fetchTxInfo(hash); return !!info; }
  catch (e) { return `ERROR:${String(e).slice(0, 60)}`; }
}
async function walletState(addr) {
  try {
    const utxos = await provider.fetchAddressUTxOs(addr);
    let state = null, funds = 0n, fundsCount = 0;
    for (const u of utxos) {
      if (!u.output.plutusData) { funds += lovelaceOf(u); fundsCount++; continue; }
      try { const d = decodeSentinelDatum(u.output.plutusData); if (d.kind === "SpendState") state = d.state; else { funds += lovelaceOf(u); fundsCount++; } } catch {}
    }
    return { state: state ? { nonce: state.nonce, windowSpend: state.windowSpend.toString(), frozen: state.frozen } : null, funds: funds.toString(), fundsCount, utxos: utxos.length };
  } catch (e) { return { error: String(e).slice(0, 120) }; }
}
const wallets = {
  "launch4-A (setup ok, funding failed)": "addr_test1wrmlkq0xjsxqvup392qhmfkg574gzygx5980km5vflt0fpc79axa5",
  "launch4-B (S3, cleanup recovered)": "addr_test1wrg8z84jj7jz4y8zlm9hvg73lqnvvyt349zcj3y8lg8q65gazndff",
  "launch4-C (S5, cleanup failed)": "addr_test1wpmway04p8g79jr5c42vj5sh7dsht2v6cylgqwej8jq232qd4xmfp",
  "launch4-D (S6/S7, cleanup failed)": "addr_test1wpl24mt23hz8c5az7vtx0g7tlvlzgf2w4mk4x5qk6vzwq5c4keqtc",
  "run1-A (orphan, 100M)": "addr_test1wpp67ldq026699s0xdewvxg9v5kwea50ah30z780egp34kczvu4zc",
  "run2-A (orphan, 98M)": "addr_test1wzrlfn03ufy5pnrfjj0m4ypfr6axwmhwesjltr5lr8ur67q94xge2",
  "diag1 (orphan, 20M)": "addr_test1wpq3kdur0y5jdrk5muv63f2flzl4h25dfl24w3qspsy2xcg4dhjz5",
  "diag2 (orphan, 20M)": "addr_test1wqfwz4g6lm3403hrtyvk8lcgx359nnt8637kstuc7deglesfnesty",
  "s1run2-A (S1 waves, cleanup recovered)": "addr_test1wrhhftn7fh4h9mg9dwtvd8jwfx4rl6lz68jgwv3fx9u7ugc5ayz5y",
};
for (const [name, addr] of Object.entries(wallets)) {
  console.log(name, JSON.stringify(await walletState(addr)));
}
// Key hashes: the 6 orphan recoveries + the S1 run-2 wave winners.
const hashes = {
  "recover/run1-A": "c7d3b92cffd93ef735101e1f1f7b428648e340f64c626d7390bdbb0dd726c4e2",
  "recover/run2-A": "d38107e9e9001e56f53e60fd1ff3e47380f1c6a4de34ae85251250bfadd2ccf2",
  "recover/launch4-C": "d3c4b30e844ddf2a3566a48b2b771ac5dc7fe7727947b80ee653a35684d2569d",
  "recover/launch4-D": "76ba199a55fddae5c95b43a8c315a4be7dc7dc75de1922e9214f697edcf36a94",
  "recover/diag1": "f933c2d5318ad1c71540308719d85fd2cf349342928f56738ba43ad84cda069e",
  "recover/diag2": "d797244803beec365a72490234af29210dab8b8374e61f6f8b23d04377f97a32",
  "S1-N2-winner": "20d38300f15c8e3a620041ee70c8e2a459185c98f87643d5613924a466400364",
  "S1-N5-winner": "45b6120b1e1f749995a3b906079b53bc62ad1aeaa555b975f110d81022baf0dd",
  "S1-N10-winner": "17143a56c6d3b1f7cb0114b1abf14260938e1b3d2f3a6fb526b9246f2a357d31",
  "S1-N20-winner": "b1276e5931a0c2d7bd840c796b61a6f180b8c3a0a457035b3940ec91bc83833d",
  "S1-cleanup": "52dcc63e735c8e61e02cf69befbf8ed686cbdc8aa74039994a169dea9d8f9ca4",
  "S1-agent-sweep": "42bc05d386448d36493f32f0f8ac5ae4b368d7d79028f0bdf891dab47a0b273f",
};
for (const [k, h] of Object.entries(hashes)) console.log(k, h.slice(0, 12), "on-chain:", await onChain(h));
