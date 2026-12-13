# Submission proof

Build Gasless on Pharos, Track 1 (custom `willPay` policy) with its issuer and client SDK.

- Network: Pharos Atlantic testnet, chain ID `688689`, token PROS
- `VoucherSponsor`: [`0x20FA64e11bf86812687298d823cB7cfB095FF68e`](https://atlantic.pharosscan.xyz/address/0x20FA64e11bf86812687298d823cB7cfB095FF68e), source verified, deployed in [`0xd4cfbced…0a0c`](https://atlantic.pharosscan.xyz/tx/0xd4cfbced2e25c665095e87941a97f468781f2cc14d763b36349cf8dcb53d0a0c)
- ChallengeSponsor: `0xfa219F1493D5ee63cEbC266327E40F0A299D431B`, target ReferenceApp `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`
- Accounts: A `0xC4f49cdB33619FfaBA2142785C2314eF2A95c622`, B `0xFE7c62385D84eed6eF113Bf490c2c729DBD1669a`, C `0x9d1dFe9D7E150dB7b011e9ad5d4f13318C287247`

## Initial snapshot

Before the Step 2 runs (block 34528323, from the starter kit's `./lab preflight`):

| Account | Balance (PROS) | ChallengeSponsor budget (PROS) | Nonce |
| --- | --- | --- | --- |
| A | 0.019979 | 0.02 | 1 |
| B | 0.019979 | 0.01 | 1 |
| C | 0.019979 | 0 (never granted) | 1 |

C later paid 0.002136548 PROS to deploy and configure `VoucherSponsor` (3 transactions, see `deployments/atlantic-688689.json`).

## B control (not a boundary)

| | |
| --- | --- |
| Tx | [`0xc7f633a4…b129`](https://atlantic.pharosscan.xyz/tx/0xc7f633a4ff5c32baabebb7bab6f3003acc2652d5ad691a5679c4f37c0370b129), type `0x53`, block 34528721, status 1 |
| Call | `ReferenceApp.run(1)`, payer ChallengeSponsor, sent by this repo's `SponsoredClient` |
| B balance | 0.019979 at block 34528715 → 0.019979 at block 34528721 (B paid nothing) |
| B budget | 0.01 → 0.009930346 (reservation `gasLimit × maxFeePerGas` = 34,827 × 2 gwei) |

## Boundary 1: identity and call isolation of the voucher policy (on-chain)

Script: `node scripts/verify-onchain.mjs --broadcast`. Evidence: [`evidence/voucher-policy-onchain.json`](evidence/voucher-policy-onchain.json).

`willPay` only trusts `ctx.sender == msg.sender`, so a wallet can call it directly, paying its own gas, to describe itself. This runs exactly the policy and storage writes the node runs during sponsorship, which proves the boundaries on-chain before the sponsor is funded. Approval is shown by a `VoucherCharged` log and a change in `serialOf(epoch, serial)`; a decline leaves no log and no state change. Epoch 1, serial 372.

| Step | Sender | Preview | Tx (block) | `serialOf(1, 372)` before → after |
| --- | --- | --- | --- | --- |
| A uses its own voucher | A | Approved | [`0x289a6ce9…aaa5`](https://atlantic.pharosscan.xyz/tx/0x289a6ce9962145779636c59ac79a75da07ec7f70074f5d5c5c429cf53ddaeaa5) (34528630), `VoucherCharged` emitted | none, 0 → A, 120000000000000 |
| C replays A's voucher bytes | C | VoucherForOtherSender | [`0x3a547710…a01b`](https://atlantic.pharosscan.xyz/tx/0x3a5477107fef5a54bab6a169594c7471c0098d75206a221c34b91ced4daba01b) (34528640), no log | A, 120000000000000 → unchanged |
| C forges a voucher with an unknown key | C | BadSignature | [`0x2e4afc66…0604`](https://atlantic.pharosscan.xyz/tx/0x2e4afc6662ec3f64131d18d3a0bbdcadef56b7c1cfe3f69479950d8dbc7a0604) (34528649), no log | unchanged |
| C holds a genuine voucher for A's serial | C | SerialTaken | [`0xf0174611…2c80`](https://atlantic.pharosscan.xyz/tx/0xf01746111a04fdb4d81546b8b195583c73835579f53070ed26907b21cdc12c80) (34528659), no log | unchanged |
| C's genuine voucher asks above the on-chain budget cap | C | BudgetAboveCap | [`0x337d5a61…75e4`](https://atlantic.pharosscan.xyz/tx/0x337d5a6184abc24149423f31405b80382091a6e9c9e18b04735c26d64d7a75e4) (34528669), no log | unchanged |

Result: invalid requests are blocked without touching A's legitimate seat or budget, and the last row shows the on-chain cap holding against a correctly signed voucher, the "leaked issuer key" case.

## Boundary 2: fees and quota across outcomes (real 0x53 via ChallengeSponsor)

Script: `node scripts/verify-sponsored.mjs --broadcast --contrast`. Evidence: [`evidence/sponsored-client-onchain.json`](evidence/sponsored-client-onchain.json).

| Step | Outcome | Sender balance | ChallengeSponsor budget |
| --- | --- | --- | --- |
| A `run(0)` through `SponsoredClient` | Refused before signing: `TARGET_WOULD_REVERT`. Nothing broadcast | 0.019907662 → 0.019907662 (blocks 34528728 → 34528730) | 0.02 → 0.02 |
| C `run(1)` through `SponsoredClient` | Refused before signing: `SPONSOR_WOULD_DECLINE` (`InsufficientBudget`, from ChallengeSponsor's own `checkPayment`). Nothing broadcast | 0.01767458 → 0.01767458 (block 34528731) | 0 → 0 |
| Contrast: A `run(0)` sent without the guard | [`0x5a8bbbfa…d92a`](https://atlantic.pharosscan.xyz/tx/0x5a8bbbfa5fcf16ccb8d1fed153914cfccce8fb1cc8c9790eccbc889b4090d92a), block 34528736, status 0: approved, then the target reverted | 0.019907662 → 0.019907662 (A paid nothing) | 0.02 → 0.01988 (0.00012 burned = 60,000 × 2 gwei) |

The two refusals are reproducible preflight decisions (inputs, decision, reason are in the evidence file). The contrast transaction is the on-chain proof of what the first refusal avoided.

## Bonus: concurrent race for one serial

Script: `node scripts/verify-concurrency.mjs --broadcast`. Evidence: [`evidence/voucher-concurrency-race.json`](evidence/voucher-concurrency-race.json).

The event's race micro-pool sponsor was not published, so the race runs against this policy's own "last slot": A and C each hold a genuine voucher for the same serial (506, epoch 1), as if the issuer had one slot left and handed it out twice. Both direct `willPay` calls were pre-signed offline and broadcast concurrently with `Promise.allSettled`.

| Execution order | Sender | Tx | Block · index | Outcome |
| --- | --- | --- | --- | --- |
| 1 | A | [`0xdf4b2dfe…0b26`](https://atlantic.pharosscan.xyz/tx/0xdf4b2dfedfbbe0f40572615dabc8169ad202fdf542ed9d09926806a346700b26) | 34575007 · 0 | Approved, `VoucherCharged` emitted |
| 2 | C | [`0x5797a8a9…7211`](https://atlantic.pharosscan.xyz/tx/0x5797a8a93c00fdb5c6cb35d523e1ab601add1f4177b3f058ca524cd883e97211) | 34575007 · 1 | Declined (`SerialTaken`), no log |

Both landed in the same block. Exactly one request was approved, the first to execute, and `serialOf(1, 506)` at block 34575007 is A. The ChallengeSponsor quotas were not used.

## Fee attribution

Shared registry balance changes are not used as evidence. Each fee is attributed from the receipt, the sender's balance at stated blocks and the sponsor's own logs and state.

- **B control** (`0xc7f633a4…`): receipt type `0x53`, status 1, `gasUsed` 34,266 × `effectiveGasPrice` 1 gwei = 0.000034266 PROS settled. B's balance is identical before and after, so B did not pay; the payer named in the envelope, ChallengeSponsor, did. ChallengeSponsor reserved `gasLimit × maxFeePerGas` = 0.000069654 PROS from B's budget upfront (its `QuotaReserved` log and the budget reading agree). The reservation is larger than the settlement because the reservation uses the limit and the fee cap, and refunds do not restore quota.
- **Contrast** (`0x5a8bbbfa…`): status 0 with A's balance unchanged and A's budget reduced by exactly 60,000 × 2 gwei. This is an approved call whose target reverted: the sponsor paid `gasUsed` 34,233 × 1 gwei and the quota stayed spent. A sponsor decline would look different: the sender's balance would drop and the budget would not move. This is documented protocol behaviour, not a discrepancy.
- **Refused steps**: no transaction exists, so no fee was charged to anyone. That is the purpose of the client: a declined `0x53` is included and charged to the sender, and an approved revert burns quota, so both are stopped before signing.
- **Voucher policy steps** (Boundary 1): direct, self-paid calls. Each sender paid its own gas as a normal transaction; no sponsor was involved. These receipts prove the policy's decisions and storage writes, not sponsorship fees.

## Tests

```
forge test          31 passed (incl. 2 fuzz tests x 256 runs)
npm run test:js     10 passed (SDK + issuer against the real contract on a local chain, chain ID 688689)
```

Highlights: `willPay` writes exactly one slot, two users write disjoint slots, a leaked issuer key cannot exceed the epoch ceiling, high-`s` signatures and dirty encodings are rejected, declines write nothing, and the JS EIP-712 digest equals the Solidity digest.

## Not included

No private keys, seed phrases or `.env` files are committed.
