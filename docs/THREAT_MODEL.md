# Sentinel Wallet — Threat Model

## Assets

1. Wallet funds (ADA at the sentinel script address).
2. Policy authority (who the agent is, what it may spend, where it may pay).
3. Spending state (cumulative window spend, cooldown clock, frozen flag).
4. Owner cold key; agent hot key.

## Attackers

- **Malicious / compromised agent**: holds the hot key, wants more than its policy allows.
- **External attacker**: no keys; can submit arbitrary transactions referencing any public UTXO (including a forged policy UTXO).
- **Buggy / malicious SDK**: can propose any transaction; must not be able to authorise anything the validator rejects.
- **Front-running owner/admin race**: agent tx vs owner freeze tx competing for inclusion.

## Threats and mitigations

| # | Threat | Mitigation (on-chain unless noted) |
|---|---|---|
| A1 | Fake Policy UTXO (attacker crafts a datum with generous limits) | Policy NFT check: exactly one ref input with `quantity_of == 1` for the real mint policy; datum shape alone is never trusted. Mint policy is one-shot (seed UTXO). |
| A2 | Forged policy NFT (attacker mints a same-named token) | NFT is identified by its **mint policy id**, not its name. A same-named token under another policy fails the check. |
| A3 | Invalid agent signature | Agent PKH must be in `tx.extra_signatories` (ledger-verified signatures). |
| A4 | Invalid owner signature (agent tries admin) | Admin redeemers require owner PKH in `extra_signatories`; agent key alone fails. |
| A5 | Wrong policy version | `policy_version == 1` enforced; old/new versions fail closed. |
| A6 | Missing reference input | Exactly-one-NFT-ref check fails (0 matches). |
| A7 | Duplicated policy reference | Exactly-one check fails (≥2 matches). |
| A8 | Malformed datum | `expect Some(...)` / inline-datum decode fails closed. |
| S1 | Spend exceeds `max_tx_lovelace` | Sum of payment-output lovelace (agent's own fee change excluded, see below) checked on both validator runs. |
| S2 | Cumulative spend exceeds window cap | State `window_spend` + rollover enforced; recreated state must satisfy the cap. |
| S3 | Unauthorised destination | Every payment output's payment credential must be a VKH in `allowed_destinations`. The agent's own fee-change output is exempt (it pays the agent key, not a destination). |
| S10 | Agent diverts wallet funds to itself as "change" | Wallet conservation: exactly one `WalletFunds` output holding exactly `funds_input − spend`; state output lovelace conserved. Diverted funds shrink the wallet change output and fail. |
| S11 | Wallet change missing / wrong | Same conservation check: no `WalletFunds` output, or a wrong amount, fails both `AgentSpend` runs. |
| S4 | Unauthorised asset leaves wallet | External outputs must be ADA-only in v1. |
| S5 | Expired agent | Validity interval must end before `agent_expiry_ms`. |
| S6 | Cooldown violation | Spend instant (validity lower bound) must be ≥ `last_spend_ms + cooldown_ms`. |
| S7 | Bypass state transition | Spend must consume the state UTXO and recreate it with `nonce + 1`; missing input/output fails. |
| S8 | Replay stale state | Recreated nonce must equal `old nonce + 1`; a replayed old state UTXO is already spent. |
| S9 | Concurrent double-spend | eUTXO: same state input can only be consumed once; loser fails ledger validation. |
| M1 | Agent updates its own policy | Policy UTXO lives at the owner address; spending it needs the owner key. Agent key cannot. |
| M2 | Agent unfreezes wallet | `OwnerUnfreeze` needs owner signature; frozen state also blocks `AgentSpend`. |
| M3 | Unauthorised freeze | Freeze needs owner signature; anyone else's freeze tx fails the validator. |
| M4 | Unauthorised recovery | `OwnerRecover` needs owner signature and pays only the owner. |
| R1 | Freeze race (agent tx lands before freeze confirms) | Documented, not preventable: freeze guarantees no spends *after confirmation*. Mitigation is operational — set tight `max_tx_lovelace` / short windows so one in-flight tx is bounded. |
| R2 | SDK compromise | SDK is not a security boundary; all rules re-checked on-chain. SDK rejection is UX, validator rejection is security. |
| R3 | Reference-input confusion (attacker references the real policy but a fake wallet UTXO) | Wallet UTXOs are locked at the sentinel script; spending them runs the validator, which re-checks policy + state regardless of which UTXO is referenced. |

## Explicitly out of scope / accepted risks

- **Owner key compromise**: the owner key is root by design. If it leaks, the attacker can drain via recovery and rewrite policy. Mitigation is operational (cold storage, hardware wallet) — not in v1 scope.
- **Agent key compromise within policy**: a stolen hot key can spend up to the policy limits until the owner freezes/rotates. That is the design trade-off: limits bound the blast radius; freeze + rotation are the response. Keep `max_tx_lovelace` and `max_window_spending` small.
- **In-flight spend before freeze confirmation** (R1): bounded by per-tx + window limits.
- **Fee / min-UTXO griefing**: an agent could burn its own funds on fees; it cannot touch owner funds beyond policy. Not mitigated in v1.
- **Chain reorgs**: a confirmed freeze could be reorged out on Preprod; wait for confirmations before treating a freeze as final. Same for any spend.
- **Policy UTXO availability**: the Policy UTXO is public and readable; if the owner accidentally spends it without recreating it, agent spends fail (no valid policy ref) until it is restored — fail-closed, by design.
