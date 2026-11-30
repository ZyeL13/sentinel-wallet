# Sentinel Wallet — Protocol Specification (v1)

## Datum encodings (CBOR / Constr layout)

Field order is binding — the Aiken validator and the MeshJS SDK must agree
exactly. `Bool` is Constr 0 (`False`) / Constr 1 (`True`), no fields.

### PolicyDatum — Constr 0, 10 fields

| # | Field | Type | Meaning |
|---|---|---|---|
| 0 | `owner_pkh` | ByteArray (28B) | Owner verification-key hash |
| 1 | `agent_pkh` | ByteArray (28B) | Agent verification-key hash |
| 2 | `max_tx_lovelace` | Int | Per-tx external-spend cap |
| 3 | `max_window_spending` | Int | Per-window cumulative cap |
| 4 | `allowed_destinations` | List<ByteArray> | Recipient VKHs |
| 5 | `allowed_asset_policies` | List<ByteArray> | Asset policies allowed out (v1: `[]`) |
| 6 | `agent_expiry_ms` | Int | POSIX ms; validity must end before this |
| 7 | `cooldown_ms` | Int | Min ms between agent spends |
| 8 | `window_ms` | Int | Spending-window length in ms |
| 9 | `policy_version` | Int | Must be `1` |

### SentinelDatum

- `WalletFunds` — Constr 0, `[owner_pkh]`.
- `SpendState` — Constr 1,
  `[owner_pkh, last_spend_ms, window_start_ms, window_spend, nonce, frozen]`.

### Redeemers

`AgentSpend` Constr 0, `OwnerFreeze` Constr 1, `OwnerUnfreeze` Constr 2,
`OwnerRecover` Constr 3 — all with no fields.

## Transactions

### Setup (owner, once per wallet)

1. Mint the Policy NFT: one-shot mint policy parameterised by a seed UTXO;
   mint exactly 1 token `"SENTINEL"`.
2. Create the Policy UTXO at the owner address: value = min-ADA + 1 NFT,
   inline datum = `PolicyDatum`.
3. Create the Spending-State UTXO at the sentinel script address:
   inline datum = `SpendState { last_spend_ms: 0, window_start_ms: <now>,
   window_spend: 0, nonce: 0, frozen: False }`.
4. Fund the wallet: pay ADA to the sentinel script address with inline
   datum `WalletFunds { owner_pkh }`.

### Agent spend

Inputs: ≥1 wallet-funds UTXO (redeemer `AgentSpend`), the state UTXO
(redeemer `AgentSpend`), agent's own fee/collateral inputs.
Reference inputs: the Policy UTXO (read-only, CIP-31).
Outputs: payment(s) to allowed destinations, change back to the sentinel
address (`WalletFunds` datum, exactly `funds_input − spend`), recreated
state UTXO (`SpendState`, nonce+1, same lovelace as the input state),
plus the agent's own fee change back to the agent key (excluded from
"spend" — see ARCHITECTURE.md; the wallet-conservation check is what
makes the exclusion safe).
Signers: agent key. Validity interval: finite lower bound (spend instant
= start of the enclosing slot, see ARCHITECTURE.md) and upper bound
before `agent_expiry_ms`.

### Owner freeze / unfreeze

Inputs: the state UTXO (redeemer `OwnerFreeze` / `OwnerUnfreeze`).
Outputs: recreated state, `frozen` flipped, `nonce + 1`, all else unchanged.
Signers: owner key. No policy reference required.

### Owner recovery

Inputs: wallet-funds UTXO(s) (redeemer `OwnerRecover`).
Outputs: everything to the owner address.
Signers: owner key. Works while frozen; no state input required.

### Policy update / agent rotation / revocation

Owner spends the Policy UTXO (owner key) and recreates it with a new
`PolicyDatum` + the same NFT. To revoke: set `agent_expiry_ms` to the past,
or replace `agent_pkh` with a fresh key (old key dies immediately — the
validator reads the current policy datum on every spend).
