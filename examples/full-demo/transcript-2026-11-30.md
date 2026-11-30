# Sentinel Wallet — full demo transcript (Preprod, 2026-11-30)

A real LangChain agent (gpt-6-luna via Coarena) spends from a Sentinel Wallet
under an owner-controlled on-chain policy. The owner freezes and recovers it
with the CLI. Every step below was executed live and asserted on-chain.

Policy: max 5 tADA per tx, max 20 tADA per window, destination = owner only,
cooldown 60 s, agent expiry +7 days. Sentinel: `addr_test1wpe22y0y7l4206dlx0xzs66525rckmye66q2hft0w6rwgpgqk0v6f`

| Step | What happened | Evidence |
|---|---|---|
| 0 | Wallet created + funded 20 tADA | setup [`747c14b4dbf507ec0f5ce912f2494c6ffc64bd80976d692a5493f9c5422a25aa`](https://preprod.cardanoscan.io/transaction/747c14b4dbf507ec0f5ce912f2494c6ffc64bd80976d692a5493f9c5422a25aa), funding [`1f94480c0ae853d6302f1966fb14bfe1ca6961227e7c757cf8756284980e8219`](https://preprod.cardanoscan.io/transaction/1f94480c0ae853d6302f1966fb14bfe1ca6961227e7c757cf8756284980e8219) |
| 1 | Agent pays 1 tADA — **succeeds** | spend [`6bd1b22ec2270666a39c30eb365fab60c05d8bbc8559eed1f79171faf7b29793`](https://preprod.cardanoscan.io/transaction/6bd1b22ec2270666a39c30eb365fab60c05d8bbc8559eed1f79171faf7b29793) |
| 2 | Agent tries 6 tADA (over max_tx) — **rejected by SDK** | spend 6000000 lovelace exceeds max_tx_lovelace 5000000 (nothing submitted) |
| 3 | Owner freezes the wallet (CLI) | freeze [`96a5f769cc14610d7789952b633f440f7867a349b1e558786a5e4ccdb2e9f9a2`](https://preprod.cardanoscan.io/transaction/96a5f769cc14610d7789952b633f440f7867a349b1e558786a5e4ccdb2e9f9a2) |
| 4 | Agent tries 1 tADA while frozen — **rejected** | wallet is frozen (nothing submitted) |
| 5 | Owner unfreezes (CLI) | unfreeze [`5d333eb1fcc34c48fba2899d435e6745beab00734a4d42928c7cacedff8f38eb`](https://preprod.cardanoscan.io/transaction/5d333eb1fcc34c48fba2899d435e6745beab00734a4d42928c7cacedff8f38eb) |
| 6 | Agent pays 1 tADA — **succeeds** | spend [`9aeed11378179e19392633fe39379f82f80353f1b8af33355bb719cc16978412`](https://preprod.cardanoscan.io/transaction/9aeed11378179e19392633fe39379f82f80353f1b8af33355bb719cc16978412) |
| 7 | Owner recovers the rest (18 tADA) | recover [`00ce580cf524a47de1f3b0e2fbb378a0fc5026f1a10627d363b7e4fb7bba07e2`](https://preprod.cardanoscan.io/transaction/00ce580cf524a47de1f3b0e2fbb378a0fc5026f1a10627d363b7e4fb7bba07e2) |
| 8 | Monitor + chain agree | nonce 4, frozen false, wallet 0 — `events: 158 | spends: accepted-sdk=19 submitted=16 confirmed=16 | rejected: sdk=15 chain=2 | other txs: submitted=31 confirmed=31 rejected-chain=1 | confirmed window spend: 66000000 lovelace | last spend: 2026-11-30T08:38:28.665Z | frozen: false  policy_version: 1` |

Rejections are the point: the policy is enforced twice — once by the SDK
inspection before building, once by the Aiken validator on-chain. A rejected
spend never reaches the chain, so there is no rejected-spend tx to show; the
evidence is the structured rejection reason plus the unchanged on-chain state.
