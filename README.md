# Pharos Voucher Sponsor

**Gasless onboarding for any Pharos app, with a spend ceiling that holds even if your backend key leaks.**

A reusable `willPay` sponsor policy (Track 1) plus the two off-chain pieces every app needs to use it: a voucher issuer and a client SDK that never broadcasts a transaction that would waste fees.

| | |
| --- | --- |
| Network | Pharos Atlantic testnet, chain ID `688689` |
| Deployed `VoucherSponsor` | [`0x20FA64e11bf86812687298d823cB7cfB095FF68e`](https://atlantic.pharosscan.xyz/address/0x20FA64e11bf86812687298d823cB7cfB095FF68e) (source verified) |
| Live demo | [shoupeorg.github.io/pharos-voucher-sponsor/demo](https://shoupeorg.github.io/pharos-voucher-sponsor/demo/) |
| Tests | 31 Foundry tests (2 fuzz) + 10 end-to-end JS tests on a local chain |
| On-chain evidence | [`evidence/`](evidence/) and [SUBMISSION_PROOF.md](SUBMISSION_PROOF.md) |

## The problem

A sponsor on Pharos has to protect a shared pool, and Atlantic adds three constraints that break the obvious designs:

1. **A global spend cap needs a shared counter**, but every slot `willPay` writes joins the transaction's write set. A shared counter makes every sponsored transaction run one after another.
2. **`willPay` must be deterministic**: no `block.timestamp`, `block.number`, `blockhash` or external calls. So the usual "voucher expires at time T" from other chains produces failed receipts here.
3. **Anyone can name your sponsor as payer.** Per-wallet quotas alone do not stop someone with a thousand wallets.

## The design

The app backend signs a **voucher** for a user (EIP-712). The user puts it in `payerData`. The voucher names:

| Field | Meaning |
| --- | --- |
| `sender` | The only wallet that can use it |
| `target`, `selector` | The only contract and function it pays for |
| `maxGasLimit` | Gas-limit cap, so inflated limits cannot burn budget |
| `budgetWei` | Total gas this voucher may reserve |
| `epoch` | Validity period. The operator advances the epoch to expire every older voucher at once |
| `serial` | A number in `[0, maxSerialsPerEpoch)`. The first wallet to use a serial owns it |

How each constraint is met:

- **Hard ceiling without a shared counter.** Each serial has its own storage slot, and both the serial count and the per-voucher budget are capped on-chain. One epoch can never cost more than `maxSerialsPerEpoch × maxBudgetPerVoucherWei`, even if the issuer key is stolen and signs anything. `epochExposureCapWei()` returns this number.
- **Parallel-safe.** `willPay` writes exactly one slot: the voucher's serial. Different users touch different slots. A test asserts this with storage-access recording.
- **Deterministic expiry.** Expiry is the epoch counter, a plain storage value advanced by an operator transaction. Nothing in `willPay` reads block data or calls out (`ecrecover` is a precompile).
- **Instant onboarding.** A voucher is just a signature. A new user transacts the moment the backend signs: no registration transaction, no waiting for a batch.
- **Sybil resistance where it belongs.** Telling real users from bots is impossible on-chain, so the issuer runs your rule (login, captcha, NFT ownership, account age) and can give low-trust users smaller budgets. The contract guarantees that a wallet without a voucher gets nothing, and that even admitted abuse stops at the ceiling.

Defence in depth on-chain: an owner-managed target allowlist, a global gas-limit cap, low-`s` signature enforcement, strict `payerData` decoding, pause, and issuer key rotation (rotating the key voids every outstanding voucher immediately).

See [docs/DESIGN.md](docs/DESIGN.md) for the threat model and what this does not solve.

## Why not just a verifying paymaster?

Signed sponsorship vouchers are a known pattern on Ethereum (the ERC-4337 verifying paymaster). Copying it to Pharos breaks, because Pharos runs the sponsor's `willPay` under different rules. This is what changes:

| | Ethereum verifying paymaster | VoucherSponsor on Pharos |
| --- | --- | --- |
| Expiry | `validUntil` timestamp | Epoch counter. `willPay` may not read block time |
| Leaked signer key | Can spend the whole deposit | Stops at `maxSerialsPerEpoch × maxBudgetPerVoucherWei` per epoch |
| Global limit | Off-chain bookkeeping | On-chain ceiling with no shared storage slot |
| Writes per approval | Nonce bookkeeping in a shared contract | One per-serial slot, so sponsored transactions stay parallel |
| Infrastructure | EntryPoint, bundler, UserOperations | Native `0x53` transaction, voucher in `payerData` |

## Live demo

[`demo/`](demo/) is a static page that uses the same SDK modules in the browser. A new zero-balance wallet requests a voucher and the page asks the deployed contract, live, what it would decide: your own voucher is approved; a copied voucher, a forged signature and an oversized budget are refused; and `run(0)` is approved by the policy but never sent, because it would revert and burn quota.

The demo runs against a separate instance, [`0x79c557ecce298219dA251631DA34175D047a7Be6`](https://atlantic.pharosscan.xyz/address/0x79c557ecce298219dA251631DA34175D047a7Be6) (source verified), whose issuer key is **published in the page on purpose**: anyone can sign vouchers with it, and the contract still stops each epoch at 100 serials × 0.001 PROS = 0.1 PROS. The main sponsor's issuer key stays private.

## Repository

```
contracts/VoucherSponsor.sol    the willPay policy
test/VoucherSponsor.t.sol       Foundry tests
sdk/voucher.js                  voucher encoding, EIP-712 signing and decoding
sdk/client.js                   SponsoredClient: preflight + send for any sponsor with checkPayment
sdk/tx0x53.js                   0x53 envelope encoder (adapted from the challenge starter kit)
issuer/issuer.js                VoucherIssuer: eligibility hook, serial bookkeeping, signing
issuer/server.js                minimal HTTP issuer service
bin/pharos-voucher.js           CLI: status, preview, decode
scripts/                        deploy, keeper, status and verification scripts
demo/                           browser demo (GitHub Pages)
evidence/                       on-chain evidence written by the verification scripts
```

## Install in one line

```bash
npm install github:shoupeorg/pharos-voucher-sponsor
```

```js
import { SponsoredClient } from 'pharos-voucher-sponsor';          // frontend / agent
import { VoucherIssuer } from 'pharos-voucher-sponsor/issuer';     // backend
```

### CLI, no install

```bash
npx github:shoupeorg/pharos-voucher-sponsor status <sponsor>     # config, ceiling, vault health
npx github:shoupeorg/pharos-voucher-sponsor preview --sponsor <addr> --from <addr> --to <addr> --data <hex> --payer-data <hex>
npx github:shoupeorg/pharos-voucher-sponsor decode <payerData> --sponsor <addr>
```

`preview` prints the sponsor's live decision for the exact transaction and whether the target call would revert, and exits non-zero if it should not be sent, so it fits CI and shell scripts.

## Quick start

```bash
npm ci
cp .env.example .env        # fill in keys. Never commit .env
npm test                    # Foundry + end-to-end JS tests (needs Foundry: forge, anvil)
npm run status              # live config, ceiling and vault health of the deployed sponsor
```

### Use it in your app

**1. Deploy and configure** (owner):

```bash
node scripts/deploy.mjs --broadcast   # reads VOUCHER_TARGET, MAX_SERIALS, MAX_BUDGET_WEI, MAX_GAS
```

Then set the vault gas-price cap and lock funds above the registry water level (`setVaultMaxGasPrice`, `fundAndLock`).

**2. Issue vouchers** (backend):

```js
import { VoucherIssuer } from 'pharos-voucher-sponsor/issuer';

const issuer = new VoucherIssuer({
  wallet: issuerWallet, provider, sponsor, target, selector,
  budgetWei: parseEther('0.005'), maxGasLimit: 150000n,
  eligibility: async ({ sender, session }) =>
    session?.verified ? { ok: true } : { ok: false, reason: 'login required' },
});
const { payerData } = await issuer.issue(userAddress, { session });
```

The issuer reads the sponsor's live caps on every call, gives each wallet one serial per epoch, and refuses once the epoch's serials are used up. `issuer/server.js` wraps it in `POST /voucher`.

**3. Send gasless** (frontend or agent):

```js
import { SponsoredClient } from 'pharos-voucher-sponsor';

const client = new SponsoredClient({ sponsor });
const result = await client.send(userWallet, { to: target, data, payerData });
// result.stage: SPONSORED_SUCCESS | TARGET_WOULD_REVERT | SPONSOR_WOULD_DECLINE | NOT_ACTIVATED | ...
// result.hint explains any refusal in plain words
```

Before signing, the client checks activation, simulates the target call, sizes gas from an estimate, checks the vault (exit pending, gas-price cap) and asks the sponsor's `checkPayment` for the exact transaction fields. **If the sponsor would decline, or the target would revert, nothing is broadcast**, because on Atlantic a declined `0x53` is still included and charged to the sender, and an approved call that reverts still burns quota. The client works with any sponsor that exposes `checkPayment(PaymentContext)`, including the event's ChallengeSponsor.

**4. Expire vouchers** (operator, on a schedule):

```bash
node scripts/keeper.mjs advance --broadcast
```

## Verification

```bash
npm run verify:preflight                         # read-only policy decisions on the deployed sponsor
node scripts/verify-onchain.mjs --broadcast      # policy boundaries on-chain with A and C
node scripts/verify-sponsored.mjs --broadcast --contrast   # real 0x53 txs via ChallengeSponsor, incl. B control
node scripts/verify-concurrency.mjs --broadcast  # bonus: two wallets race for one serial
```

Each script writes its evidence file with transaction hashes, block heights, previews and state reads. Results and the fee-attribution write-up are in [SUBMISSION_PROOF.md](SUBMISSION_PROOF.md).

## License

Apache-2.0
