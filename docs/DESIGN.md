# Design and threat model

## Goals

1. A new user can transact gaslessly the moment the app decides to let them.
2. The sponsor pool has a hard ceiling per period that holds even if the backend is compromised.
3. The payer never serialises the block, and every node reaches the same decision.

## Why not the usual designs

| Design | Breaks |
| --- | --- |
| Per-wallet quota only | A thousand wallets get a thousand quotas. No global ceiling |
| Global counter in `willPay` | One shared slot in every write set: sponsored transactions run one after another |
| Voucher with an expiry timestamp | `willPay` may not read `block.timestamp`; nodes can disagree, users get failed receipts |
| Voucher valid for the next N nonces | Never expires if the user stops transacting |
| Merkle allowlist per period | No instant onboarding: new users wait for the next root |
| Signed vouchers with no on-chain cap | A leaked issuer key drains the pool |

## What VoucherSponsor does

- **Serials as the global cap.** Each epoch has `maxSerialsPerEpoch` serials, and each voucher's budget is capped by `maxBudgetPerVoucherWei`. Each serial is its own slot, claimed by the first wallet to use it. Worst case per epoch = serials × budget cap, enforced on-chain with no shared write.
- **Epoch as expiry.** A storage counter advanced by the operator. Reading it is deterministic. Advancing it voids every older voucher at once.
- **One write per approval.** `(holder, spentWei)` packed into the serial's single slot. A sender's own transactions are already ordered by nonce, and different users never share a slot.
- **Reservation, not settlement.** `willPay` cannot know `gasUsed`, so it reserves `gasLimit × maxFeePerGas`, like ChallengeSponsor. Vouchers carry a gas-limit cap and the contract has a global one, so inflated limits cannot lock up budget.

## Threats

| Threat | Outcome |
| --- | --- |
| Wallet without a voucher | `MissingVoucher`. Nothing paid |
| Copying another user's voucher | `VoucherForOtherSender`. The voucher names its sender |
| Editing the budget, target or serial | `BadSignature`. Every field is signed |
| Signature malleability | High-`s` and `v ∉ {27, 28}` rejected |
| Malformed or padded `payerData` | `MalformedVoucher`. Exact length and type-range checks |
| Calling another contract or function | `TargetMismatch` / `TargetNotAllowed` / `SelectorMismatch` |
| Inflated gas limit | `GasLimitTooHigh` (voucher cap and global cap) |
| Sending value or batching calls | `NonZeroValue` / `NotSingleCall` |
| Issuer bug assigns one serial twice | First user keeps it, the other gets `SerialTaken` |
| Issuer key stolen | Spend stops at the epoch ceiling. Owner rotates the key (voids all vouchers) and/or the operator pauses or advances the epoch |
| Old vouchers hoarded | `WrongEpoch` after the next advance |
| Direct call to `willPay` describing someone else | Declined: `ctx.sender` must equal `msg.sender` |

## Not solved, on purpose

- **One person with many verified accounts.** No contract can tell people apart. The issuer's eligibility hook is where the app applies its own rule, and it can give new accounts smaller budgets. The contract bounds the damage.
- **Approved calls that revert still spend quota.** This is protocol behaviour: `willPay` runs before the target. `SponsoredClient` simulates the target and does not broadcast a call that would revert, but a state change between simulation and inclusion can still cause a revert.
- **The keeper is a trusted role.** If it stops, epochs stop advancing: existing vouchers keep working up to their budgets and no new exposure appears beyond the current epoch's ceiling. Failure is safe.
- **A preview is not a guarantee.** Another transaction in the same block can change state first. Only the decision at execution counts.

## Operating notes

- Set the ceiling to what you can afford to lose per epoch, then size the vault above the registry water level separately.
- Advance the epoch on a schedule (for example daily) and before rotating budgets.
- Keep the issuer key in your backend's secret store. Rotating it is one owner transaction.
