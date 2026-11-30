# Sentinel Wallet — LangChain Integration

A real LangChain agent that spends from a Sentinel Wallet on Cardano
Preprod. The LLM decides **what** to pay; the Sentinel policy decides
**whether** it may — enforced by the on-chain Plutus validator, not by
the prompt.

## How it works

```
operator task ──► LangGraph ReAct agent (createReactAgent)
                      │  model: ChatOpenAI → Coarena (gpt-6-luna, free tier)
                      ▼
              sentinel_spend tool (DynamicStructuredTool)
                      │  input: { to: bech32, amountLovelace: number, memo? }
                      ▼
              LangChainSentinelAdapter (implements AgentFrameworkAdapter)
                      │  1. read live policy + state from chain
                      │  2. SDK inspection (inspectAgentSpend)
                      │  3. build unsigned tx (buildAgentSpendTx)
                      ▼
              agent hot key signs → submit → await confirmation
```

- **Acceptance** returns `{ok:true, txHash, totalSpendLovelace, nextState}`.
- **Rejection** returns `{ok:false, rejected:true, stage:"sdk"|"chain", reasons:[...]}`.
  The tool **never rewrites** a rejected request: no amount trimming, no
  destination substitution, no silent retry. The agent's system prompt
  instructs it to report rejections verbatim.
- **Signing** uses the agent hot key only. The owner cold key never
  enters this package.

## Run

```bash
# from the repo root
npm install   # once

# Preprod throwaway mnemonics (never print or commit them)
export SENTINEL_OWNER_MNEMONIC="... 24 words ..."
export SENTINEL_AGENT_MNEMONIC="... 24 words ..."

# 1. Create + fund a fresh wallet (20 tADA wallet, 10 tADA agent)
node packages/agent-langchain/dist/run.js setup

# 2. Have the LLM agent pay 1 tADA to the owner address
node packages/agent-langchain/dist/run.js spend \
  --to <owner-addr> --amount 1000000

# 3. ...or give it a natural-language task (the tool args still come from the task)
node packages/agent-langchain/dist/run.js spend \
  --to <owner-addr> --amount 1000000 \
  --task "Pay 1 tADA to the owner address from the Sentinel Wallet."

# 4. Live policy + state
node packages/agent-langchain/dist/run.js status
```

State lives in `packages/agent-langchain/.demo-state.json` — public chain
data only (addresses, policy id, tx hashes), gitignored, never mnemonics.

### Model

Default `gpt-6-luna` via the Coarena OpenAI-compatible endpoint
(`https://coarena.ai/api/v1`), using the `custom.coarena-answering`
account's own $1/day free allowance. The key is resolved at runtime as
an `hsurr:` surrogate (see `src/coarena.ts`) — never in a file, env var,
or log. Override with `--model <id>` or `COARENA_MODEL` (free models:
`gpt-6-luna`, `gemini-3-8-flash`, `deepseek-v4-1-flash-1017`).

## Tests

```bash
npm test   # vitest, offline only — no chain, no LLM, no keys
```

4 tests: tool schema, over-limit spend → structured SDK rejection with
zero sign/submit calls, valid 1 tADA spend builds offline without
submitting, tool returns the rejection as JSON the LLM can read.

## Live verification (Preprod, 2026-11-30, gpt-6-luna)

Fresh wallet via `setup`, then the LLM agent via `sentinel_spend`:

- Setup: `f65e1c396a5644a30ea693801ea4e03562e203395bec008e54777240ebffea9c`
  (sentinel `addr_test1wznh5f5ytdwfg230sfzxduexvrg6zs7ksl3uagzqvh39y4s0q294c`,
  policy NFT `918f479c4370d9961217a803a4692d0492cf9799c4e07646e9189095`)
- Funding: `0cbc827d6a3b34c60dfe1bdeb3387811674f80202de5ab32bc28c8df324dbcbd`
  (20 tADA); agent funding `5624cb4a200818a60cf7282a43cd06bcc4098ff9a08dd5cf65f5e9504fad1875`
- LLM spend 1 tADA: `64d5a910aa63ddd831e6bad1f73e43fd55c04d6e5ff3a6e05d3aef522722eb43`
  (block 5472764, fee 501,020 lovelace; on-chain state after: nonce 1,
  windowSpend 1,000,000, balance 19,000,000)
- LLM over-limit spend 6 tADA: structured SDK rejection, nothing submitted —
  `spend 6000000 lovelace exceeds max_tx_lovelace 5000000` (state unchanged
  afterwards: nonce 1, balance 19,000,000).

One live failure on the way, fixed in this package: the first LLM spend
was rejected on-chain with `OutsideValidityIntervalUTxO` — the SDK
anchors validity to the wall clock, but the ledger's adopted tip can lag
true time by ~20s. `tipAnchoredValidityMs` (adapter.ts) now anchors the
validity window 30 slots behind the Koios tip; the retry landed first try.
The demo's own spend path uses the same wall-clock pattern and can hit
the same rejection — worth anchoring there too.

## Honest limits

- **The LLM decides the spend; Sentinel enforces it.** A jailbroken or
  mistaken model can only propose; the policy (max/tx, destinations,
  cooldown, window, freeze) is checked by the SDK and again by the
  validator on-chain. A proposal outside policy cannot move funds.
- **Freeze is not instantaneous.** A freeze transaction must confirm
  on-chain; a spend already in flight (or built against pre-freeze
  state) can still land. The monitor distinguishes SDK rejections from
  on-chain rejections.
- **Concurrency:** the spending-state UTXO is consumed + recreated per
  spend, so two spends racing each other will conflict — one wins, the
  other fails at submission (the loser must rebuild against fresh state).
- **Tool-calling depends on the model.** Verified live with gpt-6-luna
  (2026-11-30); if a future model cannot tool-call reliably, the agent
  degrades to plain text and the spend never happens — it fails closed.
- **Coarena stores every request/response** (per its API terms) and the
  free allowance is $1/day shared with the Dialectica answering agents
  on the same account — keep live agent runs short.
