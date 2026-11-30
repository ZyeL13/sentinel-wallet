# Sentinel Wallet — autonomous-agent demo

End-to-end scenario for the Cardano DevX entry. The demo agent is an
ordinary TypeScript program that uses the SDK exactly as a real agent
framework would: inspect first (SDK), build, sign, submit — and the
validator re-checks everything on-chain.

## Scenario

1. Owner creates the wallet (mint Policy NFT + policy/state UTXOs).
2. Owner funds the wallet with 20 tADA.
3. Agent makes an **authorised** spend (1 tADA to an allowed destination).
4. Agent attempts an **over-limit** spend (6 tADA > 5 tADA max_tx) —
   rejected by the SDK inspection *before* any transaction is built.
5. Owner **freezes** the wallet.
6. Agent attempts a spend while frozen — rejected by the SDK inspection.
7. Owner **unfreezes**, then **recovers** the remaining funds.

## Dry run (no keys, no network, no submission)

```sh
node demo.mjs --dry-run
```

Builds every transaction offline with fixture UTXOs (`completeSync`) and
shows the two rejections. This is the reproducible path for reviewers
without Preprod access.

## Live run (Cardano Preprod)

```sh
# 1. Fresh throwaway Preprod mnemonics (24 words, generated locally):
node ../../keygen.mjs        # writes .demo-keys/{owner,agent}.mnemonic (0600, gitignored)
# 2. Fund the OWNER address from the Preprod faucet (10,000 tADA / 24h):
#    https://faucet.preprod.world.dev.cardano.org/basic-faucet
# 3. Run the live demo (pauses before each submission; --yes skips pauses):
SENTINEL_OWNER_MNEMONIC="$(cat ../../.demo-keys/owner.mnemonic)" \
SENTINEL_AGENT_MNEMONIC="$(cat ../../.demo-keys/agent.mnemonic)" \
SENTINEL_DEST_ADDRESS=<a Preprod address the agent may pay> \
  node demo.mjs --live [--yes]
```

The destination address must be a Preprod address you control (it receives
the 1 tADA authorised spend). The agent needs tADA for fees — fund the
agent address with ~5 tADA from the faucet too, or from the owner address
after step 1. Every submitted tx prints its Cardanoscan link; the script
waits for confirmation after each one.

## What the demo proves (and does not prove)

- Proves: the full lifecycle assembles, submits and confirms on Preprod;
  the SDK inspection rejects over-limit and frozen spends before building;
  the validator enforces the same rules on-chain (a rejected spend never
  reaches the chain as a valid tx).
- Does not prove: a *malicious* agent being stopped on-chain — that is
  what `aiken check` (37 adversarial tests in `contracts/`) covers, and
  the freeze-race limit (an in-flight spend landing before the freeze
  confirms) is documented in `docs/ARCHITECTURE.md`, not hidden.
