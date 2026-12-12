# Pharos Voucher Sponsor

A reusable `willPay` sponsor for Pharos Atlantic (chain ID 688689) that pays gas for holders of
signed, serial-numbered vouchers issued by an app backend.

- **Instant onboarding**: a voucher is an EIP-712 signature, so users transact the moment it is signed.
- **Hard on-chain ceiling**: one epoch can never cost more than `maxSerialsPerEpoch × maxBudgetPerVoucherWei`, even if the issuer key leaks.
- **Parallel-safe**: `willPay` writes exactly one storage slot, the serial `(epoch, serial)`.
- **Deterministic**: no block time, no block number, no external contract calls. Expiry comes from an epoch counter.

Work in progress for the Build Gasless on Pharos challenge. Full docs, SDK, issuer and on-chain evidence coming next.

```bash
forge test
```
