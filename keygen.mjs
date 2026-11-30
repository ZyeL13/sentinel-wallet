// Generates FRESH throwaway Preprod-only mnemonics for the Sentinel demo.
// Prints ADDRESSES only. Mnemonics go to mode-0600 files under .demo-keys/
// (gitignored). These are testnet keys with valueless tADA — never reuse on mainnet.
import fs from "node:fs";
import { MeshWallet, generateMnemonic, resolvePaymentKeyHash } from "@meshsdk/core";
const dir = new URL("./.demo-keys/", import.meta.url).pathname;
for (const role of ["owner", "agent"]) {
  const words = generateMnemonic(256).split(" ");
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  fs.writeFileSync(`${dir}${role}.mnemonic`, words.join(" ") + "\n", { mode: 0o600 });
  console.log(`${role} address: ${address}`);
  console.log(`${role} pkh: ${resolvePaymentKeyHash(address)}`);
}
console.log("mnemonics saved to .demo-keys/ (mode 0600, gitignored). Fund the OWNER address from the Preprod faucet.");
