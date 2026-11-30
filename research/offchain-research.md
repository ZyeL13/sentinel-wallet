# Sentinel Wallet — Off-chain Stack Research

**Date:** 2026-11-30
**Scope:** Research only. No code was written, no package was installed, no
transaction was built or submitted, no wallet was created.
**Method:** Official docs / npm registry metadata fetched 2026-11-30
(Asia/Jakarta). Every factual claim below is tagged **VERIFIED** (source
fetched and quoted) or **UNVERIFIED** (could not be confirmed from an
official source in this pass — do not build on it without checking the
installed package's own `.d.ts` / docs first).
**Local environment checked this pass:** `node v24.22.1`, `npm 10.9.4`;
`cardano-cli`, `cardano-node`, `aiken`, `docker` all **absent**
(`which` returned nothing for them). Disk 128 GB free, 4 CPUs, ~7.7 GB RAM
(only ~834 MB available at check time — tight for a full node sync).

> ⚠️ Lineage warning — read first. There are now **three** things called
> "Lucid / Evolution", and sources constantly conflate them:
>
> 1. **Original Lucid** (Spacebudz, `lucid-cardano`, Deno-first) —
>    docs at `lucid.spacebudz.io`. Old API: `new Lucid({ provider })`,
>    `selectWalletFromSeed()`, `newTx().readFrom()`.
> 2. **Lucid Evolution** (`@lucid-evolution/lucid`, Anastasia Labs) —
>    the brief's named library. Current version **0.8.9** (VERIFIED,
>    registry, below). API differs from (1); e.g. Demeter (checked
>    against 0.8.2) shows `await Lucid(provider, "Preprod")`.
> 3. **Evolution SDK** (`@evolution-sdk/evolution`, IntersectMBO /
>    No Witness Labs) — the rewrite/successor of (2), Effect-based,
>    current version **0.8.0, published 2026-10-28** (VERIFIED, npm.io /
>    cardanoupdates). The Cardano Developer Portal curriculum now
>    teaches (3) under the name "Evolution", not (2).
>
> Any example copied from `lucid.spacebudz.io` is therefore **original
> Lucid, not Lucid Evolution** until proven otherwise. The examples in
> §1.5 / §2.5 are labelled per-method for exactly this reason.

---

## 0. Recommendation up front

**Primary off-chain library: MeshJS (`@meshsdk/core`, 1.9.2).**

Reasons (each expanded in §2.6):

1. **Only stack with a no-Docker local ledger.** Mesh ships
   `ScalusEmulator` (`@meshsdk/scalus-emulator`), an in-memory ledger
   that runs `MeshTxBuilder` code unchanged — VERIFIED,
   developers.cardano.org local-testing page. This VM has no Docker
   and the brief forbids Docker unless absolutely necessary, so Yaci
   DevKit (Docker) and Evolution's devnet (Docker) are both blocked
   here. Mesh also offers a **hosted** Yaci devnet with no setup.
2. **Stable 1.x versioning.** 1.9.2 (VERIFIED, npm registry) vs
   Lucid Evolution 0.8.9 (pre-1.0, minor bumps may break) and
   Evolution SDK 0.8.0 (also pre-1.0, plus an Effect learning curve).
3. **Reference inputs, Plutus V3 mint/spend, and inline datums are
   documented on meshjs.dev itself** for the current API (§2.4–2.5),
   including the old→new (`MeshTxBuilder` → `TxBuilder` parts)
   migration page.
4. **Keyless Preprod reads work.** `KoiosProvider('preprod')` needs
   no API key (VERIFIED, §3.3), so the demo can read chain state
   before anyone creates a Blockfrost/Maestro account; Blockfrost is
   the drop-in upgrade path.
5. **Ecosystem weight in 2026.** 311,234 `@meshsdk/core` downloads
   1 Jan–7 Nov 2026, 889 GitHub projects depending on it (VERIFIED,
   Mesh 2026 maintenance report via gov.tools / HackMD).

**Keep Lucid Evolution as the documented fallback** (and spike
Evolution SDK for ~1 h only if the team already knows Effect — do not
make it the 8-hour-build primary). The on-chain Aiken validators do
not change either way; only the transaction-builder code is swapped.

---

## 1. Lucid Evolution (`@lucid-evolution/lucid`)

### 1.1 Version and install — VERIFIED

- **Latest version as of 2026-11-30: `0.8.9`.**
  VERIFIED — `https://registry.npmjs.org/@lucid-evolution/lucid/latest`
  returns `"_id": "@lucid-evolution/lucid@0.8.9"`,
  tarball `lucid-0.8.9.tgz`. Corroborated by Socket.dev
  (`https://socket.dev/npm/package/@lucid-evolution/lucid`, version
  0.8.9, "Package last updated on 29 Oct 2026") and inspect.software
  (0.8.9, published ~16 days before 2026-11-15 crawl).
- **Install command:** `npm install @lucid-evolution/lucid`
  — VERIFIED as the package name + standard npm install; the
  official install page itself
  (`https://anastasia-labs.github.io/lucid-evolution/install`) was
  fetched this pass and rendered **without its code blocks**
  (prerequisites Node.js ≥ 14 and npm/yarn/pnpm/bun were visible,
  install commands were not). So the command is the obvious npm
  spelling, but it was **not** VERIFIED verbatim from the official
  docs page. Pin it in the build: `npm install @lucid-evolution/lucid@0.8.9`.
  Note the registry metadata for 0.8.9 lists its own devDeps as
  `vitest ^2.1.8` — i.e. the library itself tests with Vitest.
- **Prerequisites:** Node.js ≥ 14 (VERIFIED, official install page).
  This VM has Node v24.22.1 — satisfies it.
- **Licence / description:** MIT; "Next-generation transaction
  builder for highly scalable dApps on Cardano" (VERIFIED, registry).
- **Successor note:** Evolution SDK `@evolution-sdk/evolution`
  **0.8.0, published 2026-10-28** (VERIFIED,
  `https://npm.io/package/@evolution-sdk/evolution/v/0.3.18` index
  page shows "0.8.0 • Published 2 weeks ago", updated 2026-10-28;
  corroborated by cardanoupdates listings of
  `@evolution-sdk/evolution@0.8.0` on 28-10-2026). The Developer
  Portal curriculum's "Evolution" client
  (`import { preprod, Client } from "@evolution-sdk/evolution"`) is
  this successor, **not** Lucid Evolution — do not copy its
  `Client.make(preprod).withBlockfrost(...)` code into a
  Lucid-Evolution build.

### 1.2 Providers (Preprod) — VERIFIED / mixed

Lucid Evolution providers, per Anastasia Labs / Demeter / Developer
Portal sources:

| Provider | Constructor / shape | Key needed? | Source |
|---|---|---|---|
| **Blockfrost** | `new Blockfrost(url, projectId?)` — URL `https://cardano-preprod.blockfrost.io/api/v0`, project id sent as `project_id` header | **Yes** — free account, one project per network, key starts with `preprod...` | VERIFIED — developers.cardano.org `use-a-provider` page; Demeter Blockfrost docs ("checked against `@lucid-evolution/lucid` 0.8.2": "`Blockfrost` takes a URL and an optional project id") |
| **Kupmios** (Kupo + Ogmios) | `new Kupmios(kupoUrl, ogmiosUrl, { kupoHeader, ogmiosHeader })` — Demeter example, checked against 0.8.2: Kupo `https://cardano-preprod-v2.kupo-m1.dmtr.host`, Ogmios `https://cardano-preprod-v6.ogmios-m1.dmtr.host` (note: Ogmios URL is `https://` in that Demeter snippet, `ws://` in old Lucid docs — use the Demeter form for 0.8.x) | Depends on host: self-hosted = no key; Demeter hosted = `dmtr-api-key` header (free Demeter account) | VERIFIED (Demeter Kupo docs, `https://demeter.run/docs/kupo`); self-hosted form (`kupoUrl: http://localhost:1442`, `ogmiosUrl: ws://localhost:1337`) is from **original** Lucid docs (`lucid.spacebudz.io`) — shape may differ in Evolution, UNVERIFIED for 0.8.9 |
| **Maestro** | `new Maestro({ network: "Preprod", apiKey, turboSubmit: false })` | **Yes** — free account at `https://dashboard.gomaestro.org/`; free "Artist" tier reported as 1M credits/month, 10 req/s (see §3.4) | Constructor shape VERIFIED only for **original** Lucid (`lucid.spacebudz.io/docs/getting-started/choose-provider/`); UNVERIFIED for Lucid Evolution 0.8.9. Maestro network options `Preview` / `Preprod` / `Mainnet` VERIFIED via `@maestro-org/typescript-sdk` README |
| **Koios** | Listed as a supported provider ("Blockfrost, Kupmios, Maestro, Koios, UTxORPC, YACI DevKit, and more" — AdaPulse summary of Lucid Evolution) | Koios public tier needs **no key** (§3.3) | Provider **existence** VERIFIED (secondary summary); exact 0.8.9 constructor/call signature **UNVERIFIED** — not found in an official 0.8.x source this pass |
| **UTxORPC / Yaci DevKit** | Listed as supported (same AdaPulse summary) | n/a | UNVERIFIED for exact 0.8.9 API |

- **Instantiation (Evolution 0.8.x):** `const lucid = await Lucid(provider, "Preprod");`
  VERIFIED — Demeter Kupo docs, checked against 0.8.2. This is a
  **function call, not `new Lucid({...})`** — the `new Lucid`
  form is original Lucid. Network strings observed: `"Preprod"`,
  `"Mainnet"`, `"Preview"`, `"Custom"`.
- **Custom provider:** original Lucid docs describe implementing the
  `Provider` interface (`class MyProvider extends Provider`).
  UNVERIFIED for Evolution 0.8.9.

### 1.3 Works without a paid API key on Preprod? — VERIFIED, with a split answer

- **Yes, for reads, via Koios public tier** — no key, 5,000 req/day,
  100 req/10 s (VERIFIED, §3.3). Whether Lucid Evolution 0.8.9's
  Koios provider actually works keyless end-to-end (UTxO fetch +
  submit + evaluate) was **not** verified this pass — test it first
  after install; if it fails, Koios is still usable directly over
  HTTP as a read layer.
- **Yes, for reads + submit, via Blockfrost free tier** — free
  forever, no credit card, 50,000 req/day, 10 req/s sustained,
  500-request burst (VERIFIED, §3.2). A free **account + project**
  is still required; the key is free, not absent.
- **No — not with zero setup.** There is no documented keyless
  Blockfrost/Maestro path. Maestro needs a (free) account + key.
  Demeter hosted ports need a (free) Demeter key.
- **Self-hosted Kupmios needs no third-party key at all**, but
  needs a synced node + Kupo + Ogmios (§3.5) — not realistic in
  the 8-hour window on this VM.

### 1.4 Wallet from seed (test only) — MIXED, read carefully

- **Original Lucid (VERIFIED, `lucid.spacebudz.io` + raw
  `lucid.ts` source):**
  `lucid.selectWalletFromSeed(seed, { addressType?: "Base" | "Enterprise", accountIndex?: number, password?: string })`.
  Also `selectWalletFromPrivateKey(privateKey)` and
  `selectWallet(api)` (CIP-30, §4).
- **Lucid Evolution 0.4.x era (secondary, DeepWiki on
  IndigoProtocol/cardano-mcp):** `selectWallet.fromSeed()` —
  different spelling (`selectWallet` as a namespace, not
  `selectWalletFromSeed`).
- **Lucid Evolution 0.8.9: UNVERIFIED.** Neither spelling was
  confirmed against 0.8.9's own docs or `.d.ts` this pass.
  **Action before coding:** after `npm install`, read
  `node_modules/@lucid-evolution/lucid/dist/index.d.ts` and use
  exactly what it exports. Do not copy either spelling blindly.

### 1.5 Minimal working example (Lucid Evolution) — SYNTHESIS, NOT VERBATIM

The sketch below is assembled from the verified fragments above.
Each line is tagged. **It has not been executed; treat it as a
starting point to type-check against the installed 0.8.9 `.d.ts`,
not as verified-working code.**

```ts
// VERIFIED package name; install: npm install @lucid-evolution/lucid@0.8.9
import { Blockfrost, Data, Lucid } from "@lucid-evolution/lucid";

// VERIFIED (Demeter, checked vs 0.8.2): Blockfrost takes URL + optional project id.
// VERIFIED endpoint: https://cardano-preprod.blockfrost.io/api/v0
// Key from env only — never hardcode, never log (see §4).
const provider = new Blockfrost(
  "https://cardano-preprod.blockfrost.io/api/v0",
  process.env.BLOCKFROST_PROJECT_ID, // free-tier key, starts with "preprod..."
);

// VERIFIED (Demeter, 0.8.2): Lucid() is a function, network "Preprod".
const lucid = await Lucid(provider, "Preprod");

// UNVERIFIED for 0.8.9 — two candidate spellings exist (§1.4).
// Check dist/index.d.ts first; one of these is wrong for 0.8.9:
//   lucid.selectWalletFromSeed(mnemonic)          // original Lucid
//   lucid.selectWallet.fromSeed(mnemonic)         // Evolution 0.4.x era
// TEST ONLY: mnemonic from env, 24 words, Preprod funds only.
const lucidWithWallet = lucid.selectWalletFromSeed(process.env.TEST_MNEMONIC!);

// --- Read UTXOs at an address ---
// VERIFIED for original Lucid (lucid.spacebudz.io); UNVERIFIED for Evolution 0.8.9.
const walletAddress = await lucidWithWallet.wallet.address();
const utxos = await lucidWithWallet.utxosAt(walletAddress);

// --- Build a tx with a CIP-31 reference input, inline datum, mint, sign, submit ---
// .readFrom(), .payToContract(), .mint(), .attachScript(), Data.to() —
// VERIFIED for original Lucid (lucid.spacebudz.io/docs/getting-started/smart-contract/);
// UNVERIFIED for Evolution 0.8.9 (same names expected, not confirmed).
// "policyId" here is the minting-policy hash; "policyUtxo" is the Policy UTXO
// to be read (not spent) via reference input — the Sentinel pattern.
const tx = await lucidWithWallet
  .newTx()
  .readFrom([policyUtxo])                       // CIP-31 reference input
  .collectFrom([stateUtxo], Data.to(redeemer))  // spend + recreate state UTXO
  .payToContract(
    walletAddress,                              // new state UTXO back to script
    { Inline: Data.to(nextStateDatum) },        // inline datum (original-Lucid spelling: { Inline: ... })
    { lovelace: 2_000_000n },
  )
  .mint({ [policyId]: 1n }, Data.to(mintRedeemer)) // policy NFT mint (1 token)
  .attachScript(mintingPolicy)
  .commit();
const signedTx = await tx.sign().commit();
const txHash = await signedTx.submit();
```

Notes on the sketch:

- `Data.to(...)` / `Data.void()` and `payToContract(addr, { Inline: Data.to(...) }, assets)`
  are original-Lucid spellings (VERIFIED there). Evolution 0.8.x
  may use a different datum-encoding helper — check `.d.ts`.
- `readFrom` in original Lucid takes UTxOs; it is also how a
  reference **script** is used (`.payToAddressWithData(addr,
  { scriptRef: validator }, lovelace)` to deploy one, then
  `.readFrom([scriptUtxo])` to use it) — VERIFIED, original Lucid
  docs / Plutus Pioneer notes.
- BigInt lovelace (`20000000n`) is the original-Lucid convention;
  Evolution 0.8.x uses Effect-based types in places — another
  reason to check `.d.ts` before assuming `n` suffixes work.
- **No paid key is needed for the Blockfrost free tier** (§3.2),
  but a free account + project **is** needed; for a truly keyless
  first run, swap the provider for Koios (§3.3) and re-test.

---

## 2. MeshJS (`@meshsdk/core`) — the alternative

### 2.1 Version and install — VERIFIED

- **Latest version as of 2026-11-30: `1.9.2`.**
  VERIFIED — `https://registry.npmjs.org/@meshsdk/core/latest`
  returns `"_id": "@meshsdk/core@1.9.2"`, tarball
  `core-1.9.2.tgz`, licence Apache-2.0. (Earlier 2026 sources cite
  1.9.0, 31 May 2026, and 1.9.1, 19 Jun 2026 — VERIFIED via the
  Mesh 2026 maintenance report and jsDelivr, which lists 1.9.1
  updated 2026-06-19. The **date** 1.9.2 was published was **not**
  in the fetched registry snippet — UNVERIFIED, re-check with
  `npm view @meshsdk/core time` at build time.)
- **Install:** `npm install @meshsdk/core` — VERIFIED verbatim,
  meshjs.dev home page and Lesson 1
  (`https://meshjs.dev/resources/cardano-course/01-wallet-send-lovelace`).
  Pin it: `npm install @meshsdk/core@1.9.2`. Lesson 1's
  `package.json` shows `"@meshsdk/core": "^1.9.0"`.
- **Prerequisites:** Node.js v20+ (VERIFIED, Mesh Lesson 1;
  standalone guide says Node 18+). This VM (Node v24) satisfies it.
  TypeScript ≥ 4.7 recommended (VERIFIED, meshjs.dev TypeScript
  page). ESM project (`"type": "module"` in `package.json`) is the
  documented shape (VERIFIED, Lesson 1).
- **Companion packages (same 1.9.x line):** `@meshsdk/wallet`
  (headless wallet), `@meshsdk/core-cst`, `@meshsdk/common`,
  `@meshsdk/transaction` (`MeshTxBuilder`), `@meshsdk/scalus-emulator`
  (in-memory ledger, §2.7). The registry metadata for 1.9.2 lists
  `@meshsdk/common 1.9.2`, `@meshsdk/wallet 1.9.2`,
  `@meshsdk/core-cst 1.9.2`, `@meshsdk/transaction 1.9.2`,
  `@meshsdk/provider 1.9.0-beta.101` as dependencies.

### 2.2 Providers (Preprod) — VERIFIED

From `https://meshjs.dev/providers` (fetched):

| Provider | Construction | Key? |
|---|---|---|
| `BlockfrostProvider` | `new BlockfrostProvider("<YOUR_API_KEY>")` — VERIFIED verbatim, Mesh Lesson 1 + providers page | Yes, free Blockfrost key (§3.2) |
| `KoiosProvider` | `new KoiosProvider('preprod')` — network string `'api' \| 'preview' \| 'preprod' \| 'guild'` (VERIFIED, MeshJS commit history / Koios docs) | **No** — public tier (§3.3) |
| `MaestroProvider` | Listed as a Mesh provider | Yes, free Maestro key |
| `OgmiosProvider` + Kupo | Mesh has **no single Kupmios provider** — pair `OgmiosProvider` with Kupo and pass Demeter keys through each provider's connection options (VERIFIED, developers.cardano.org `query-the-chain` page) | Depends on host |
| `YaciProvider` | `new YaciProvider("http://localhost:3001")`, optional admin URL; hosted devnet `new YaciProvider()` → `https://yaci-node.meshjs.dev/api/v1/` (VERIFIED, meshjs.dev Yaci pages) | No (local/hosted devnet) |
| `Nexus`, UTxO RPC, Iagon Insight | Listed on providers page | Varies |

All providers implement a common `IFetcher` / `ISubmitter` /
`IEvaluator` interface (VERIFIED, meshjs.dev providers page), so
swapping Blockfrost ↔ Koios is a one-line change:
`fetchAddressUTxOs(address)`, `fetchProtocolParameters()`,
`submitTx(signedTx)` are the same calls.

### 2.3 Wallet from seed (test only) — VERIFIED

From Mesh Lesson 1 (verbatim, fetched):

```ts
import { MeshCardanoHeadlessWallet, AddressType } from "@meshsdk/wallet";

// VERIFIED: MeshCardanoHeadlessWallet.brew() generates a new 24-word mnemonic.
const mnemonic = MeshCardanoHeadlessWallet.brew();

const wallet = await MeshCardanoHeadlessWallet.fromMnemonic({
  networkId: 0, // 0 = preprod testnet, 1 = mainnet — VERIFIED
  walletAddressType: AddressType.Base,
  mnemonic: mnemonic as string[],
});
const address = await wallet.getChangeAddressBech32(); // addr_test1...
```

- `getUtxosMesh()` fetches the wallet's UTXOs; `signTx(tx, partialSign)`;
  `submitTx(tx)` (VERIFIED, Lesson 1 method table).
- **Caution, VERIFIED in the docs' own example:** Lesson 1 prints
  the mnemonic with `console.log("Your mnemonic phrases are:", mnemonic)`.
  **Do not copy that into Sentinel** — see §4. Generate once,
  fund via faucet, then use the address only.

### 2.4 Reference inputs, datum, mint, Plutus V3 — VERIFIED (with an API-transition caveat)

Mesh is mid-migration between two transaction APIs. Both are
documented on meshjs.dev; **pick one and pin it — do not mix them
in one transaction.**

**New API — `TxBuilder` parts (current docs, VERIFIED,
`https://meshjs.dev/apis/txbuilder/utxos`):**

```ts
import { output, referenceInput, spend } from "@meshsdk/core";

// CIP-31 reference input: read, not spent. VERIFIED verbatim:
// "`referenceInput` puts an output into the transaction without
//  spending it: a Plutus script sees its address, value and datum...
//  An output read by several parts is one reference input."
const built = await builder.build(
  [
    referenceInput({ utxo: refUtxo }),   // <-- Sentinel Policy UTXO goes here
    output({ address: recipient, value: { lovelace: 2_000_000n } }),
  ],
  { payer: wallet },
);
// built.referenceInputs lists them. VERIFIED.
```

- Spending a script UTXO (new API, VERIFIED, migration page):
  `spend.plutus({ utxo: scriptUtxo, script, redeemer: { data: mConStr0([]) } })`
  where `script` is `{ code, version }` (`version: "V3"` for new
  scripts). Datum on a hash-locked output: `datum: { data }`.
- Locking with inline datum (new API, VERIFIED, migration page):
  `output({ address, value: { lovelace: 10_000_000n }, datum: { type: "inline", data } })`;
  datum-hash form: `datum: { type: "hash", data }`.

**Old API — `MeshTxBuilder` (still documented, VERIFIED,
migration page + Mesh transaction skill):**

- Mint (Plutus V3): `mintPlutusScriptV3() -> mint() -> mintingScript() -> mintRedeemerValue() -> ...`
  — method names from the MeshJS transaction skill
  (secondary source, `skillmd.com/skills/meshjs/mesh-transaction`);
  **UNVERIFIED against meshjs.dev itself this pass** — confirm in
  the installed `@meshsdk/transaction` types.
- Native mint: `mint() -> mintingScript() -> ...` (same caveat).
- Script spend: `spendingPlutusScriptV3() -> txIn() -> txInScript() -> txInDatumValue() -> txInRedeemerValue() -> ...`
  (same caveat).
- Inline datum (old): `.txOutInlineDatumValue(datum)` (VERIFIED,
  migration page mapping old→new); datum-hash:
  `.txOutDatumHashValue(d)`; reference inputs (old):
  `.spendingTxInReference(refTxHash, 0)` (script in a reference
  output) and `.readOnlyTxInReference(refTxHash, 1)` (a datum the
  script reads) — VERIFIED, migration page.
- **Datum/redeemer formats (VERIFIED, Mesh skill + meshjs.dev
  data docs):** `"Mesh"` (default) uses `{ alternative: 0,
  fields: [...] }` via `mConStr0 / mConStr1` from
  `@meshsdk/common`; `"JSON"` (cardano-cli format) uses
  `constructor` via `conStr0, integer, byteString` helpers.
  **Rule: the `type` parameter must match the format.** For Aiken
  datums, the Mesh skill ships an Aiken-type → Mesh mapping
  (`AIKEN-MAPPING.md`) — useful for the Sentinel datum, but
  secondary; verify field order against the Aiken blueprint.
- `resolveDataHash(datum)` exists for finding a UTXO by datum hash
  (VERIFIED, MeshJS commit example using `new KoiosProvider('preprod')`).

**Plutus V3:** default to V3 for new Conway-era scripts
(VERIFIED, Mesh skill version table: V1 Alonzo legacy, V2 Babbage,
**V3 Conway = new scripts, default choice**). Mesh 2026 work
included the Plutus V3 cost-model fix ahead of the PV11 hard fork
(VERIFIED, Mesh 2026 maintenance report).

### 2.5 Minimal working example (MeshJS) — VERIFIED core, SYNTHESIS for script parts

Send-lovelace part is **verbatim from Mesh Lesson 1** (fetched);
the script/reference-input part is assembled from the verified
migration + utxos pages.

```ts
// VERIFIED: npm install @meshsdk/core@1.9.2
import { BlockfrostProvider, MeshTxBuilder } from "@meshsdk/core";
import { MeshCardanoHeadlessWallet, AddressType } from "@meshsdk/wallet";

// VERIFIED (Lesson 1): BlockfrostProvider takes the preprod API key.
const provider = new BlockfrostProvider(process.env.BLOCKFROST_API_KEY!);
// Keyless alternative (VERIFIED provider exists; swap one line):
// import { KoiosProvider } from "@meshsdk/core";
// const provider = new KoiosProvider("preprod");

const wallet = await MeshCardanoHeadlessWallet.fromMnemonic({
  networkId: 0,
  walletAddressType: AddressType.Base,
  fetcher: provider,
  submitter: provider,
  mnemonic: process.env.TEST_MNEMONIC!.split(" "), // TEST ONLY, env only, §4
});

const utxos = await wallet.getUtxosMesh();
const changeAddress = await wallet.getChangeAddressBech32();

// VERIFIED (Lesson 1): plain send.
const unsignedTx = await new MeshTxBuilder({ fetcher: provider, verbose: true })
  .txOut("addr_test1...", [{ unit: "lovelace", quantity: "1500000" }])
  .changeAddress(changeAddress)
  .selectUtxosFrom(utxos)
  .complete();
const signedTx = await wallet.signTx(unsignedTx, false);
const txHash = await wallet.submitTx(signedTx);

// SYNTHESIS — script spend + reference input + inline datum + Plutus V3 mint
// (old MeshTxBuilder spelling; confirm each method in installed types, §2.4):
//   .spendingPlutusScriptV3()
//   .txIn(stateUtxo.input.txHash, stateUtxo.input.outputIndex)
//   .txInInlineDatumPresent()
//   .txInRedeemerValue(mConStr0([...]))        // redeemer, "Mesh" format
//   .txInScript(walletScriptCode)
//   .readOnlyTxInReference(policyTxHash, policyIndex) // CIP-31 Policy UTXO
//   .mintPlutusScriptV3()
//   .mint("1", policyId, tokenName)
//   .mintingScript(policyMintCode)
//   .mintRedeemerValue(mConStr0([]))
//   .txOut(scriptAddress, [{ unit: "lovelace", quantity: "2000000" }])
//   .txOutInlineDatumValue(mConStr0([...]))   // next state datum
//   .changeAddress(changeAddress).selectUtxosFrom(utxos).complete();
// New-API equivalent (VERIFIED shapes): referenceInput({ utxo }),
// spend.plutus({ utxo, script: { code, version: "V3" }, redeemer }),
// output({ address, value, datum: { type: "inline", data } }).
```

### 2.6 MeshJS vs Lucid Evolution — comparison for Sentinel

| Dimension | MeshJS 1.9.2 | Lucid Evolution 0.8.9 |
|---|---|---|
| Version stability | **1.9.2, stable 1.x** (VERIFIED) | 0.8.9, pre-1.0; minor = breaking (VERIFIED) |
| Local testing without Docker | **ScalusEmulator in-memory ledger** (VERIFIED, §2.7) + hosted Yaci devnet | No in-memory emulator found; Evolution SDK's devnet is Docker-based (VERIFIED, Dev Portal) |
| Reference inputs (CIP-31) | `referenceInput()` (new) / `.readOnlyTxInReference()` (old) — VERIFIED on meshjs.dev | `.readFrom()` — VERIFIED for original Lucid only; UNVERIFIED for 0.8.9 |
| Plutus V3 datum/mint | `mintPlutusScriptV3`, `spendingPlutusScriptV3`, `mConStr0`, inline-datum output parts — VERIFIED (new API) / secondary (old mint chain) | `Data.to`, `.mint`, `.payToContract` — VERIFIED for original Lucid only; UNVERIFIED for 0.8.9 |
| Providers | Blockfrost / Koios (keyless) / Maestro / Ogmios / Yaci / Nexus / UTxO RPC, one interface — VERIFIED | Blockfrost / Kupmios / Maestro / Koios / UTxORPC / Yaci listed — VERIFIED as a list; exact 0.8.9 signatures mixed (§1.2) |
| Wallet from seed (test) | `MeshCardanoHeadlessWallet.fromMnemonic` + `brew()` — VERIFIED verbatim | Two conflicting spellings across eras; 0.8.9 UNVERIFIED (§1.4) |
| Aiken interop | Aiken-type → Mesh data mapping in Mesh skill; Mesh used by Aiken docs | Aiken blueprint (`plutus.json`) consumption is a stated Lucid feature (original Lucid, VERIFIED) |
| Docs quality for a cold start | Lesson 1 end-to-end (mnemonic → faucet → send) — VERIFIED, fetched | Official install page rendered without code blocks this pass; docs fragmented across original-Lucid / Evolution / Evolution-SDK sites |
| Ecosystem 2026 | 311k downloads Jan–Nov 2026; 889 dependent projects (VERIFIED) | ~34k downloads/month (npm, via inspect.software, Oct–Nov 2026); smaller |
| Downsides | Heavier, opinionated; API mid-migration (MeshTxBuilder → TxBuilder parts) — pin one; React/Svelte extras irrelevant to a CLI/SDK | Closer to a minimal tx-builder; Evolution SDK is the long-term successor, so Lucid Evolution itself may be a dead-end branch — confirm maintenance intent before betting the SDK on it |

**Recommendation (restated): MeshJS primary.** The deciding
factors for an 8-hour build on this VM are the in-memory emulator
(no Docker, §2.7) and the fact that every Mesh call the Sentinel
SDK needs was verifiable verbatim on meshjs.dev, whereas Lucid
Evolution 0.8.9's exact method names were not verifiable from
official sources in this pass.

### 2.7 Local simulation / emulator fallback — VERIFIED

From developers.cardano.org
`https://developers.cardano.org/docs/developers/curriculum/start-building/local-testing/`
(fetched):

- **In-memory emulator (recommended for Sentinel unit/integration
  tests):** `ScalusEmulator` from `@meshsdk/scalus-emulator`.
  Seeded with initial UTXOs + a slot config
  (`SLOT_CONFIG_NETWORK["preview"]`, `setSlot(...)`); `MeshTxBuilder`
  code runs against it unchanged as fetcher/submitter/evaluator.
  "Submitted transactions are validated under real ledger rules and
  mutate the emulator's state: scripts are evaluated, fees are
  charged, and a transaction with an expired validity window is
  rejected." Limits (VERIFIED, same page): "it is not a node: there
  is no networking, no real confirmation timing, and no provider API
  surface."
- **Yaci DevKit (standalone devnet):** bundles node + Yaci Store
  indexer + viewer + Ogmios + Kupo + **Blockfrost-compatible API**,
  so an SDK configured for Blockfrost connects unchanged. Runs via
  **Docker Compose, standalone zip, or NPM package** (VERIFIED,
  same page). The Mesh Yaci page's quick-start uses Docker
  (`docker run ... bloxbean/yaci-devkit:latest`, VERIFIED,
  `https://meshjs.dev/providers/yaci`). **Blocked on this VM:
  Docker is not installed and the brief forbids it unless
  absolutely necessary** — try the NPM/zip route first, or use the
  hosted devnet below.
- **Hosted Yaci devnet (no setup):** `new YaciProvider()` →
  `https://yaci-node.meshjs.dev/api/v1/` (VERIFIED,
  `https://meshjs.dev/yaci`). Fastest path to a live chain for the
  demo if Preprod is unavailable.
- **Evolution devnet (`@evolution-sdk/devnet`):** programmatic,
  Docker-based cluster (node + Kupo + Ogmios), funded from genesis
  (VERIFIED, Dev Portal local-testing page, full code sample with
  `Cluster.make`, `withKupmios`, `withSeed`). Docker-gated, and it
  belongs to Evolution SDK, not Lucid Evolution.
- **Sentinel test strategy implied:** (1) Aiken unit tests for
  validators; (2) Mesh `ScalusEmulator` for SDK tx-building +
  script-evaluation tests (fast, deterministic, no Docker, no
  faucet); (3) Preprod as the final rehearsal only (20-second
  confirmations, faucet funds, public visibility — VERIFIED, same
  page). Label emulator results as simulated, never as testnet
  confirmations.

---

## 3. Cardano Preprod testnet — endpoints, faucet, keys

### 3.1 Network facts — VERIFIED

- **Preprod** = public testnet running mainnet's current protocol
  and parameters; day-to-day development and final pre-launch
  validation. **Preview** = receives upgrades weeks before mainnet,
  1-day epochs. Testnet addresses start with `addr_test`.
  (VERIFIED, developers.cardano.org `Choose a Network`.)
- **Network magic:** Preprod `1`, Preview `2`
  (`cardano-cli --testnet-magic 1`) (VERIFIED, same page +
  testnets.cardano.org getting-started).
- **Explorer:** `https://preprod.cardanoscan.io/` (VERIFIED via
  Mesh Lesson 1 / Andamio guide); aggregated at
  `explorer.cardano.org` with `/preprod` suffix (VERIFIED, Dev
  Portal).

### 3.2 Faucet — VERIFIED

- **URL: `https://docs.cardano.org/cardano-testnet/tools/faucet/`**
  (VERIFIED, docs.cardano.org "Testnets faucet" page, fetched via
  search; also linked from Mesh Lesson 1 and the Developer Portal).
- **Flow:** select environment **Preprod Testnet** → action
  **Receive test ADA** → paste `addr_test1...` address → complete
  CAPTCHA → **Request funds**. API Key field is **optional**
  ("Enter an API key to bypass rate limiting" — VERIFIED, faucet
  page text). No account needed for the basic flow.
- **Amount / limit:** **10,000 tADA per request, once every
  24 hours per address**, funds arrive within 1–2 minutes
  (VERIFIED, multiple guides: datawallet, Andamio Preprod setup;
  the 10,000 figure is consistent across them). Return unused tADA
  to the faucet when done (VERIFIED, Dev Portal + faucet page).
- **Programmatic form (secondary):**
  `curl -X POST 'https://faucet.preprod.world.dev.cardano.org/send-money/<ADDRESS>?api_key=<redacted>'`
  (VERIFIED only via testnets.cardano.org getting-started text;
  needs an issued API key — **do not use without one**; the web
  form is the default path).
- Older docs mention 1,000 tADA per claim (Plutus Pioneer notes) —
  superseded by the current 10,000 figure above.

### 3.3 Blockfrost Preprod — VERIFIED

- **Endpoint: `https://cardano-preprod.blockfrost.io/api/v0`**
  (VERIFIED, developers.cardano.org `use-a-provider`, with
  mainnet `https://cardano-mainnet.blockfrost.io/api/v0` and
  preview `https://cardano-preview.blockfrost.io/api/v0` alongside).
- **Auth:** `project_id` header:
  `curl -H "project_id: $BLOCKFROST_PROJECT_ID" https://cardano-preprod.blockfrost.io/api/v0/blocks/latest`
  (VERIFIED, same page).
- **Key:** **required, but free.** Create a free account at
  `https://blockfrost.io`, **+ ADD PROJECT**, name it, select the
  network; each project is scoped to **one network** and its
  `project_id` starts with the network name, e.g. `preprod...`
  (VERIFIED, Dev Portal).
- **Free tier (Starter): 50,000 requests/day, 1 project,
  1 webhook, 100 MB IPFS, no credit card** (VERIFIED — Blockfrost
  blog, `https://blog.blockfrost.io/blockfrost-supports-midnight/`:
  "The free tier gives you 50,000 requests per day with no credit
  card required"; corroborated by Blockfrost pricing pages as
  reported 14 Nov 2026 in secondary comparisons).
- **Rate limit: 10 req/s sustained per IP, 500-request burst,
  refilling at 10/s, on every tier below Enterprise; quotas reset
  at midnight UTC; HTTP 429 = rate, 402 = daily quota exhausted,
  418 = auto-ban if hammering continues** (VERIFIED via secondary
  comparisons that cite Blockfrost docs, checked Sep–Nov 2026 —
  not re-fetched from blockfrost.io itself this pass, so treat the
  429/402/418 ladder as secondary-verified).
- **Self-hosting:** backend + SDKs + OpenAPI spec are open source;
  a Docker image runs your own instance against your own node +
  db-sync (VERIFIED, Dev Portal) — Docker-gated here.

### 3.4 Koios Preprod — VERIFIED

- **Endpoint: `https://preprod.koios.rest/api/v1`**
  (VERIFIED — `https://www.koios.rest/guide/introduction.html`
  table: Mainnet `https://api.koios.rest/`, Preview
  `https://preview.koios.rest/`, **PreProd
  `https://preprod.koios.rest/`**; and developers.cardano.org:
  `.withKoios({ baseUrl: "https://preprod.koios.rest/api/v1" })`).
  Note: older `/api/v0` URLs also appear in the wild; **`/api/v1`
  is the current version** (VERIFIED, koios-rest docs + Go client
  constants; spec v1.4.2 shipped 2026-07-14 per Nexus comparison).
- **Key: NOT required (public tier).** "API Keys: Not Required"
  for Public; required only for Free/Pro/Premium/Custom
  (VERIFIED, `https://www.koios.rest/tiers.html`).
- **Public tier limits: 5,000 requests/day, 100 requests/10 s,
  30 s query timeout, CORS restricted** (VERIFIED, tiers page).
  **Free tier (registered, still $0): 50,000/day, 100/10 s,
  CORS open** — registration is via wallet-signed flow on the
  Koios site (VERIFIED, tiers page + Nexus comparison). Tokens are
  valid across networks; hit-rates counted separately for
  mainnet vs testnets (VERIFIED, tiers page note).
- **This is the only VERIFIED keyless Preprod provider in this
  research.** Use it for the first keyless demo run; register for
  the free tier before any sustained testing (also fixes the
  CORS restriction if a browser demo is ever added).

### 3.5 Maestro Preprod — PARTLY VERIFIED

- **Network options:** `Preview`, `Preprod`, `Mainnet`
  (VERIFIED, `@maestro-org/typescript-sdk` README; TS SDK install
  `npm i @maestro-org/typescript-sdk`; client shape
  `new MaestroClient(new Configuration({ apiKey, network: "Preprod" }))`).
- **Key: required; free account** at
  `https://dashboard.gomaestro.org/` (VERIFIED, Maestro SDK READMEs).
- **Free tier:** "Artist is free (1M credits/month, 10 req/s,
  hard-capped)" — from the Nexus-vs-Maestro comparison (secondary,
  claims verified against primary sources July 2026); **not**
  re-fetched from Maestro's own pricing page this pass
  (that page now 404s / moved, per the same comparison), so
  **UNVERIFIED as a current figure — re-check at
  `https://www.gomaestro.org/` / `https://docs.gomaestro.org/`
  before budgeting on it.** Maestro is the fallback provider, not
  the primary; do not gate the build on its free tier.
- Maestro's indexer endpoints include datum/script/tx CBOR fetch
  and redeemer evaluation (secondary, Nexus comparison) — useful
  if Blockfrost/Koios evaluation proves insufficient; UNVERIFIED
  against Maestro docs this pass.

### 3.6 cardano-cli / cardano-node on this VM — VERIFIED (local check)

- **Not installed here** (VERIFIED, `which` check 2026-11-30:
  no `cardano-cli`, `cardano-node`, `aiken`, `docker`).
- **Precompiled binaries exist upstream** (no install attempted):
  IntersectMBO `cardano-node` GitHub releases ship
  `cardano-node-<ver>-linux-amd64.tar.gz` containing both
  `cardano-node` and `cardano-cli` (VERIFIED, Hydra tutorial
  example: version `11.1.3`,
  `curl -L https://github.com/IntersectMBO/cardano-node/releases/download/11.1.3/cardano-node-11.1.3-linux-amd64.tar.gz`).
  Release `11.2.0` is listed on 28-10-2026 (VERIFIED, cardanoupdates)
  — but the **latest tag as of 2026-11-30 was not checked**;
  UNVERIFIED, run `curl -s https://api.github.com/repos/IntersectMBO/cardano-node/releases/latest`
  at build time if the CLI path is chosen.
- **Building from source is NOT realistic in the 8-hour window:**
  needs GHC + Cabal via `ghcup`, libsodium, and a multi-hour
  `cabal build all` (VERIFIED, cardano-node install docs / Guild
  Operators). Do not attempt.
- **Running a Preprod node is NOT realistic in the window
  either:** needs the binary + Preprod config files from
  `https://book.world.dev.cardano.org/environments.html`, a Mithril
  snapshot bootstrap (`mithril-client cardano-db download latest`)
  and then chain sync; hardware guidance for a node is 2 cores /
  24 GB RAM / 150 GB disk for mainnet (VERIFIED, node install docs)
  — this VM has 4 cores / 7.7 GB RAM (~834 MB free at check) /
  128 GB free disk, i.e. RAM is the binding constraint and the box
  is already memory-pressured.
- **What IS realistic without a node:**
  1. `cardano-cli` **binary alone** (download + extract, no node)
     for offline key/address generation and tx inspection — cheap,
     no sync, no Docker. Worth doing if the CLI demo needs
     `cardano-cli address build` / `key generate` outside the SDK.
  2. **No node at all:** Mesh `ScalusEmulator` for tests (§2.7)
     + Koios/Blockfrost hosted Preprod for the live demo (§3.3–3.4).
- **Recommendation:** do **not** install/run `cardano-node` for
  Sentinel. Use (1) optionally for CLI key tooling and (2) as the
  default. If a real local chain is later required, the first
  choice is Yaci DevKit via its **NPM/zip** distribution (not
  Docker), or the hosted Yaci devnet — both VERIFIED as existing
  options (§2.7).

---

## 4. CIP-30 and seed handling for the local CLI demo

### 4.1 What CIP-30 is — VERIFIED

- **CIP-30** ("Cardano dApp-Wallet Web Bridge") defines the JS
  interface a wallet injects as `window.cardano.<walletName>`.
  After user approval via `enable()`, the dApp can call
  `getNetworkId`, `getUtxos`, `getBalance`, `getUsedAddresses` /
  `getUnusedAddresses` / `getChangeAddress`, `signTx`, `signData`,
  `submitTx`. **"Because the wallet performs every signature
  internally, the website never sees the seed phrase or private
  keys."** (VERIFIED, `https://cardano.org/glossary/cip-30/`.)
- `signTx(tx, partialSign?)` returns a **witness set, not a
  complete signed transaction** — the dApp must merge witnesses
  into the built tx and submit the complete tx (VERIFIED, OneKey
  CIP-30 docs, which implement the same standard).
- `signTx` / `signData` "must request the user's consent in an
  informative way for each and every API call" (VERIFIED, CIP-30
  spec as quoted in secondary coverage).
- **Relevance to Sentinel:** CIP-30 is a **browser** bridge. The
  Sentinel CLI/SDK is a **server-side / headless** tool, so it does
  **not** use CIP-30 for the owner/agent keys — it uses a headless
  wallet (`MeshCardanoHeadlessWallet.fromMnemonic` / Lucid seed
  wallet, §1.4/§2.3). CIP-30 matters only if a browser demo is
  added later (e.g. owner approves a freeze in Eternl/Lace);
  in that case the wallet stays the signer and the SDK only ever
  handles unsigned CBOR + witnesses. Do not present CIP-30 as the
  CLI's signing mechanism.

### 4.2 What NOT to do — VERIFIED principles + project rules

- **Never log seeds / mnemonics / private keys.** VERIFIED
  principle: "Whoever holds the private key controls the funds,
  there is no password reset" (Developer Portal, Keys & Wallets);
  "Never put a wallet seed phrase or private key in a model prompt,
  agent configuration, or tool context" (secondary, quoting
  Cardano guidance); "An API key identifies and bills *you*. Store
  it in an environment variable on your backend, never commit it,
  and never ship it in client-side code" (VERIFIED, Dev Portal
  `use-a-provider`). The Sentinel brief repeats it: "Never expose
  private keys in logs. Never hardcode production secrets."
- Concretely for the demo CLI:
  - Seed/mnemonic **only** from an env var
    (e.g. `SENTINEL_TEST_MNEMONIC`) or a `0600`-permission file
    outside the repo; never from a CLI argument (arguments leak
    into shell history / `ps`), never in `console.log`, never in
    test fixtures committed to git, never in the demo transcript.
  - Mesh's own Lesson 1 **prints the mnemonic** (`console.log`)
    — do not copy that line.
  - API keys (`BLOCKFROST_PROJECT_ID`, Maestro key) likewise env-only;
    print only the address / tx hash / policy id, never the key.
  - `.gitignore` must cover `.env`, `*.skey`, `*.vkey` (if
    cardano-cli keys are generated), and any wallet JSON.
  - If a seed is ever pasted into a log/chat by accident, treat the
    wallet as compromised: rotate (new mnemonic), move funds, do
    not "un-share" it.
- **Test wallets only on Preprod.** A Preprod mnemonic must never
  be reused on mainnet; addresses are distinguishable
  (`addr_test1...` vs `addr1...`) but the **keys are the same
  derivation** — a leaked test mnemonic that is also a mainnet
  mnemonic loses mainnet funds. Generate fresh, Preprod-only
  mnemonics per developer/demo.

### 4.3 Standard test-wallet generation — VERIFIED

- **Mesh (VERIFIED, Lesson 1):**
  `MeshCardanoHeadlessWallet.brew()` → 24-word mnemonic →
  `fromMnemonic({ networkId: 0, walletAddressType: AddressType.Base, mnemonic })`
  → `getChangeAddressBech32()` → fund at the faucet (§3.2).
  Cardano wallets use **15 or 24 words** (BIP-39, 2048-word list;
  24 words = 256 bits entropy) under the Icarus standard (CIP-3)
  and CIP-1852 derivation (VERIFIED, Dev Portal Keys & Wallets).
- **Lucid (original, VERIFIED):** `walletFromSeed(seed, ...)`
  derives Base/Enterprise addresses, account index 0 by default.
  Evolution 0.8.9 spelling UNVERIFIED (§1.4).
- **cardano-cli (if the binary-only route is taken, §3.6):**
  `cardano-cli address key-gen`, `address build --testnet-magic 1`
  — standard CLI flow (VERIFIED in outline by testnets.cardano.org
  getting-started; exact flags to be re-checked against the
  installed CLI's `--help` at build time, UNVERIFIED verbatim here).
- **Yaci devnet shortcut (VERIFIED, Dev Portal):** a fresh devnet
  "starts with 20 addresses funded from a well-known test
  mnemonic" and `topup` funds any other address — no faucet, no
  key management, but the mnemonic is public by design, so it is
  devnet-only by construction.

---

## 5. TypeScript test tooling — vitest vs jest

### 5.1 Versions — VERIFIED (npm registry, 2026-11-30)

- **Vitest latest: `5.1.2`.** VERIFIED —
  `https://registry.npmjs.org/vitest/latest` returns
  `"version": "5.1.2"`, engines
  `"node": "^22.12.0 || ^24.0.0 || >=26.0.0"`. (Secondary
  comparisons observed 5.1.1 on 2026-11-19 and 5.0.4 on
  2026-10-13; 5.1.2 supersedes both.)
- **Jest latest: `30.5.2`.** VERIFIED —
  `https://registry.npmjs.org/jest/latest` returns
  `"version": "30.5.2"`, engines
  `"node": "^18.14.0 || ^20.0.0 || ^22.0.0 || >=24.0.0"`.
- **This VM runs Node v24.22.1** — satisfies both engines
  (Vitest needs ≥ 22.12; Jest needs ≥ 18.14).

### 5.2 Recommendation: Vitest

| Dimension | Vitest 5.1.2 | Jest 30.5.2 |
|---|---|---|
| ESM + TypeScript out of the box | **Yes, via Vite pipeline, no transform config, no flags** (secondary comparisons, consistent) | **Experimental ESM** — needs `NODE_OPTIONS=--experimental-vm-modules` + `jest.unstable_mockModule` for mocks (secondary, consistent across 2026 comparisons) |
| TS transform | Built in (esbuild via Vite) | Babel preset, `ts-jest`, or Node type-stripping (Jest 30.5.2+) |
| API | Jest-compatible (`describe`/`it`/`expect`/`vi.fn`); set `test: { globals: true }` in `vitest.config.ts` for Jest-style globals | Native Jest API |
| Fit for Sentinel | **Best fit:** new ESM-first TS SDK/CLI; both candidate off-chain libs are ESM (`"type": "module"`); Lucid Evolution's own repo tests with Vitest (VERIFIED, 0.8.9 devDeps) | Better only if a large existing CJS/Babel suite exists (none here) or React Native (not applicable) |
| Node floor | ^22.12 / ^24 / ≥26 — OK on Node 24 | Wider (^18.14+) — only matters if the runtime is pinned older |

- **Install (Vitest):**
  `npm install -D vitest` then `npx vitest run`.
  Add a `test` script: `"test": "vitest run"`.
  (Install spelling VERIFIED in secondary guides; the package
  name/version above are registry-VERIFIED.)
- **Install (Jest, for reference only — not recommended):**
  `npm install -D jest ts-jest @types/jest` (plus Babel or
  ESM-flag config). Not recommended: it reintroduces the exact
  ESM friction the Sentinel SDK (ESM, `import` throughout) will
  hit on every run.
- **Also consider `node:test` (zero-dependency):** built into
  Node, ESM-native, but no `expect`-style matchers and thinner
  mocking (secondary). Only if the suite stays tiny and mock-free;
  Vitest is the safer default, and it is what Lucid Evolution
  itself uses.
- **Type-checking note:** neither runner type-checks by default —
  run `tsc --noEmit` as a separate CI step (consistent across
  secondary comparisons; standard practice, not a version claim).

---

## 6. Decisions / open verifications for the build phase

| # | Decision / check | Status |
|---|---|---|
| 1 | Primary off-chain lib = **MeshJS 1.9.2**; Lucid Evolution = fallback | Decided here (§0, §2.6) |
| 2 | Pin exact versions: `@meshsdk/core@1.9.2`, `vitest@5.1.2` (dev) | Do at `npm install` |
| 3 | After install, read `node_modules/@lucid-evolution/lucid/dist/index.d.ts` and confirm/reject `selectWalletFromSeed` vs `selectWallet.fromSeed`, `.readFrom`, `Data.to`, `.payToContract` for 0.8.9 — **before** writing the Lucid fallback path | Open, UNVERIFIED (§1.4–1.5) |
| 4 | After install, confirm Mesh old-vs-new tx API: is `MeshTxBuilder` still exported in 1.9.2, and are `mintPlutusScriptV3` / `spendingPlutusScriptV3` / `.readOnlyTxInReference` present? If the new `TxBuilder` parts API is the documented path in 1.9.2, build Sentinel on it, not on `MeshTxBuilder` | Open, partly UNVERIFIED (§2.4) |
| 5 | Provider for first live run: **Koios public (keyless)** for reads; **Blockfrost free tier** (free account + project) for submit/evaluate. Create the Blockfrost Preprod project before the demo; keep the key in env only | Do at build time |
| 6 | Maestro free-tier figures (1M credits/mo, 10 req/s) | UNVERIFIED current — re-check before relying on it (§3.5) |
| 7 | Latest `cardano-node`/`cardano-cli` release tag | UNVERIFIED as of 2026-11-30 — check only if the CLI-binary route (§3.6) is taken |
| 8 | Local testing: **ScalusEmulator** for unit/integration tests; hosted Yaci devnet as the live-chain fallback; **no Docker, no local node** in the 8-hour build | Decided here (§2.7, §3.6) |
| 9 | Faucet: `https://docs.cardano.org/cardano-testnet/tools/faucet/`, 10,000 tADA / 24 h / address | Ready to use (§3.2) |
| 10 | Seeds: env-only, never logged, Preprod-only, fresh per demo; CIP-30 is browser-only and not the CLI signing path | Rule for build (§4) |

## 7. Sources

- npm registry — `@lucid-evolution/lucid` latest (0.8.9):
  `https://registry.npmjs.org/@lucid-evolution/lucid/latest`
- npm registry — `@meshsdk/core` latest (1.9.2):
  `https://registry.npmjs.org/@meshsdk/core/latest`
- npm registry — `vitest` latest (5.1.2):
  `https://registry.npmjs.org/vitest/latest`
- npm registry — `jest` latest (30.5.2):
  `https://registry.npmjs.org/jest/latest`
- Lucid Evolution install page:
  `https://anastasia-labs.github.io/lucid-evolution/install`
- Cardano Developer Portal — Use a Provider (Blockfrost/Koios/Nexus endpoints + keys):
  `https://developers.cardano.org/docs/developers/curriculum/production/use-a-provider/`
- Cardano Developer Portal — Query the Chain (provider table, Koios keyless, Mesh Kupmios note):
  `https://developers.cardano.org/docs/developers/curriculum/start-building/query-the-chain/`
- Cardano Developer Portal — Local Testing (ScalusEmulator, Yaci, Evolution devnet):
  `https://developers.cardano.org/docs/developers/curriculum/start-building/local-testing/`
- Cardano Developer Portal — Choose a Network (Preprod/Preview, magic numbers, faucet):
  `https://developers.cardano.org/docs/get-started/networks/explorers/`
- Cardano Docs — Testnets faucet:
  `https://docs.cardano.org/cardano-testnet/tools/faucet/`
- Cardano Docs — Getting started with testnets:
  `https://testnets.cardano.org/cardano-testnets/getting-started`
- Mesh Lesson 1 — Hello World (install, `brew()`, BlockfrostProvider, send):
  `https://meshjs.dev/resources/cardano-course/01-wallet-send-lovelace`
- Mesh — Blockchain Providers:
  `https://meshjs.dev/providers`
- Mesh — UTxOs and Inputs (`referenceInput`, new TxBuilder parts):
  `https://meshjs.dev/apis/txbuilder/utxos`
- Mesh — Migrate Smart Contracts (old MeshTxBuilder → new parts, incl. `readOnlyTxInReference`):
  `https://meshjs.dev/apis/txbuilder/migration/smart-contracts`
- Mesh — Yaci local devnet + hosted devnet:
  `https://meshjs.dev/yaci` and `https://meshjs.dev/providers/yaci`
- Mesh — API reference: `https://meshjs.dev/apis`
- Koios — Start building / endpoints:
  `https://www.koios.rest/guide/introduction.html`
- Koios — Tiers & Pricing (public 5k/day, no key):
  `https://www.koios.rest/tiers.html`
- Blockfrost free tier (50k/day, no card):
  `https://blog.blockfrost.io/blockfrost-supports-midnight/`
- Demeter — Blockfrost docs (Lucid Evolution 0.8.2 check):
  `https://demeter.run/docs/blockfrost`
- Demeter — Kupo docs (Kupmios, Lucid Evolution 0.8.2 check):
  `https://demeter.run/docs/kupo`
- Maestro TypeScript SDK README (networks, free account):
  `https://socket.dev/npm/package/@maestro-org/typescript-sdk/files/1.6.3/README.md`
- Mesh vs Evolution SDK comparison (lineage, 2026 state):
  `https://learncardano.io/kb/comparisons/mesh-vs-evolution-sdk/`
- Mesh 2026 maintenance report (downloads, 1.9.0/1.9.1 dates, PV11):
  `https://hackmd.io/@Mesh-Team/B1k5KEA3bl`
- Original Lucid — Interact with smart contracts (`readFrom`, `payToContract`, `Data.to`, mint):
  `https://lucid.spacebudz.io/docs/getting-started/smart-contract/`
- Original Lucid — Choose a provider (Blockfrost/Kupmios/Maestro):
  `https://lucid.spacebudz.io/docs/getting-started/choose-provider/`
- CIP-30 glossary: `https://cardano.org/glossary/cip-30/`
- Evolution SDK on npm: `https://npm.io/package/@evolution-sdk/evolution/v/0.3.18`
  (shows 0.8.0, published 2026-10-28)
- Socket.dev — `@lucid-evolution/lucid` (0.8.9):
  `https://socket.dev/npm/package/@lucid-evolution/lucid`
- Hydra tutorial — cardano-node 11.1.3 binary download:
  `https://hydra.family/head-protocol/unstable/docs/tutorial`
- Vitest vs Jest 2026 comparisons (secondary, for ESM/Jest-experimental claims):
  `https://quashbugs.com/blog/vitest-vs-jest`,
  `https://www.qable.io/knowledge-hub/comparisons/vitest-vs-jest`
