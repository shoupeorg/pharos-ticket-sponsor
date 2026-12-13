// SPDX-License-Identifier: Apache-2.0
// SponsoredClient: preflight + send for Pharos 0x53 sponsored transactions.
//
// The key rule it protects users from: on Atlantic a declined sponsored transaction is still
// included and the SENDER pays its gas, and an approved call whose target reverts still burns the
// sponsor's quota. So nothing is broadcast unless (1) the sponsor's read-only policy check approves
// the exact transaction fields and (2) the target call simulates without reverting.

import { ethers } from 'ethers';
import { signSponsoredTransaction } from './tx0x53.js';

export const VOUCHER_SPONSOR_DECISIONS = [
  'Approved',
  'Paused',
  'WrongChain',
  'NotSingleCall',
  'NonZeroValue',
  'MissingVoucher',
  'MalformedVoucher',
  'VoucherForOtherSender',
  'WrongEpoch',
  'SerialOutOfRange',
  'TargetMismatch',
  'TargetNotAllowed',
  'SelectorMismatch',
  'GasLimitTooHigh',
  'BudgetAboveCap',
  'BadSignature',
  'SerialTaken',
  'InsufficientBudget',
];

/** Decision order of the event's ChallengeSponsor, which exposes the same checkPayment shape. */
export const CHALLENGE_SPONSOR_DECISIONS = [
  'Approved',
  'Paused',
  'WrongChain',
  'SenderMismatch',
  'NotSingleCall',
  'WrongTarget',
  'NonZeroValue',
  'WrongSelector',
  'GasLimitTooHigh',
  'InsufficientBudget',
];

const CTX = '(uint256,address,uint64,uint64,uint256,uint256,(address,uint256,bytes)[],bytes)';
export const sponsorIface = new ethers.Interface([
  `function checkPayment(${CTX} ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)`,
  `function willPay(${CTX} ctx) returns (bool)`,
]);
const registryIface = new ethers.Interface([
  'function lockedBalanceOf(address) view returns (uint256)',
  'function maxGasPriceOf(address) view returns (uint256)',
  'function withdrawalOf(address) view returns (uint256 amount, uint256 readyBlock)',
]);

export const ATLANTIC = {
  chainId: 688689n,
  rpcUrl: 'https://atlantic.dplabs-internal.com',
  explorerUrl: 'https://atlantic.pharosscan.xyz',
  sponsorRegistry: '0x6971878d08a820dcd2ac83a879752788ade4f6c5',
};

/** Hint shown to developers for each decline, so errors are actionable. */
export const DECLINE_HINTS = {
  Paused: 'The sponsor is paused by its operator.',
  WrongChain: 'Sign for chain ID 688689.',
  NotSingleCall: 'Send exactly one call per sponsored transaction.',
  NonZeroValue: 'Sponsored calls must send zero value.',
  MissingVoucher: 'Request a voucher from the app backend and pass it as payerData.',
  MalformedVoucher: 'payerData must be the 289-byte encoded voucher.',
  VoucherForOtherSender: 'This voucher was issued to a different wallet.',
  WrongEpoch: 'The voucher expired with the previous epoch. Request a new one.',
  SerialOutOfRange: 'The voucher serial is above the sponsor seat count.',
  TargetMismatch: 'The transaction calls a different contract than the voucher allows.',
  TargetNotAllowed: 'The sponsor owner has not allowlisted this contract.',
  SelectorMismatch: 'The transaction calls a different function than the voucher allows.',
  GasLimitTooHigh: 'Lower the gas limit to the voucher and sponsor caps.',
  BudgetAboveCap: 'The voucher budget is above the sponsor maximum.',
  BadSignature: 'The voucher was not signed by the current issuer key.',
  SerialTaken: 'Another wallet already holds this voucher serial.',
  InsufficientBudget: 'The voucher budget is used up. Request a new voucher or pay gas yourself.',
  SenderMismatch: 'The context sender must be the transaction sender.',
  WrongTarget: 'The sponsor only pays for its configured target contract.',
  WrongSelector: 'The sponsor only pays for its configured function.',
};

export class SponsoredClient {
  /**
   * @param {object} opts
   * @param {string} opts.sponsor        Sponsor contract address.
   * @param {ethers.JsonRpcProvider} [opts.provider]
   * @param {string} [opts.rpcUrl]
   * @param {string[]} [opts.decisions]  Decision names, in enum order. Defaults to VoucherSponsor's.
   * @param {bigint} [opts.gasBufferBps] Gas estimate buffer, 12000 = +20%.
   */
  constructor(opts) {
    this.provider = opts.provider ?? new ethers.JsonRpcProvider(opts.rpcUrl ?? ATLANTIC.rpcUrl, undefined, { staticNetwork: true });
    this.sponsor = ethers.getAddress(opts.sponsor);
    this.decisions = opts.decisions ?? VOUCHER_SPONSOR_DECISIONS;
    this.gasBufferBps = BigInt(opts.gasBufferBps ?? 12000n);
    this.registry = opts.registry ?? ATLANTIC.sponsorRegistry;
  }

  async chainId() {
    if (!this._chainId) this._chainId = (await this.provider.getNetwork()).chainId;
    return this._chainId;
  }

  /** Builds the PaymentContext tuple the node would pass to willPay for these fields. */
  async buildContext(tx) {
    return [
      tx.chainId ?? (await this.chainId()),
      ethers.getAddress(tx.sender),
      BigInt(tx.nonce),
      BigInt(tx.gasLimit),
      BigInt(tx.maxFeePerGas),
      BigInt(tx.maxPriorityFeePerGas ?? 0n),
      [[ethers.getAddress(tx.to), BigInt(tx.value ?? 0n), tx.data ?? '0x']],
      tx.payerData ?? '0x',
    ];
  }

  /** Read-only policy decision for the exact transaction fields, at `blockTag`. */
  async previewDecision(tx, blockTag = 'latest') {
    const ctx = await this.buildContext(tx);
    const raw = await this.provider.call({
      to: this.sponsor,
      from: tx.sender,
      data: sponsorIface.encodeFunctionData('checkPayment', [ctx]),
      blockTag,
    });
    const [decision, reserveWei, remainingWei] = sponsorIface.decodeFunctionResult('checkPayment', raw);
    const name = this.decisions[Number(decision)] ?? `Unknown(${decision})`;
    return {
      approved: Number(decision) === 0,
      decision: Number(decision),
      decisionName: name,
      hint: DECLINE_HINTS[name] ?? null,
      reserveWei,
      remainingWei,
    };
  }

  /** Simulates the target call from the sender. A revert here would still burn sponsor quota. */
  async simulateTarget({ sender, to, data, value = 0n }, blockTag = 'latest') {
    try {
      await this.provider.call({ from: sender, to, data, value, blockTag });
      return { ok: true };
    } catch (err) {
      return { ok: false, revertData: err?.data ?? null, message: err?.shortMessage ?? err?.message };
    }
  }

  /** Sponsor vault health: locked balance, gas-price cap and whether an exit is pending. */
  async vaultHealth() {
    const [locked, cap, withdrawal] = await Promise.all([
      this.provider.call({ to: this.registry, data: registryIface.encodeFunctionData('lockedBalanceOf', [this.sponsor]) }),
      this.provider.call({ to: this.registry, data: registryIface.encodeFunctionData('maxGasPriceOf', [this.sponsor]) }),
      this.provider.call({ to: this.registry, data: registryIface.encodeFunctionData('withdrawalOf', [this.sponsor]) }),
    ]);
    const [pendingExitWei] = registryIface.decodeFunctionResult('withdrawalOf', withdrawal);
    const lockedWei = BigInt(locked);
    const maxGasPriceWei = BigInt(cap);
    // Approximation from the Atlantic docs: about 200 PROS of water level at a 10 gwei cap.
    const approxWaterLevelWei = maxGasPriceWei * 20_000_000_000n;
    return {
      lockedWei,
      approxWaterLevelWei,
      likelyBelowWaterLevel: lockedWei < approxWaterLevelWei,
      maxGasPriceWei,
      pendingExitWei,
      exiting: pendingExitWei > 0n,
    };
  }

  /**
   * Runs every check and returns a plan. Nothing is signed or sent.
   * @returns {Promise<{ok:boolean, stage:string, reason?:string, hint?:string, tx?:object, decision?:object}>}
   */
  async prepare({ sender, to, data = '0x', value = 0n, payerData = '0x', gasLimit, maxFeePerGas, maxPriorityFeePerGas = 0n }) {
    sender = ethers.getAddress(sender);
    const [chainId, nonce, balance, block] = await Promise.all([
      this.chainId(),
      this.provider.getTransactionCount(sender, 'pending'),
      this.provider.getBalance(sender),
      this.provider.getBlock('latest'),
    ]);

    // 1. Activation: on Atlantic the sender account must exist (funded once, or nonce > 0).
    if (nonce === 0 && balance === 0n) {
      return { ok: false, stage: 'NOT_ACTIVATED', reason: 'SenderNotActivated', hint: 'Fund the wallet once from the Atlantic faucet. After that it can run gasless.' };
    }

    // 2. Target simulation: a revert would burn quota even after approval.
    const sim = await this.simulateTarget({ sender, to, data, value });
    if (!sim.ok) {
      return { ok: false, stage: 'TARGET_WOULD_REVERT', reason: 'TargetReverts', hint: 'The call reverts. Not sending it saves your sponsor quota.', detail: sim };
    }

    // 3. Gas sizing from an estimate, so an inflated limit never burns quota.
    if (!gasLimit) {
      const est = await this.provider.estimateGas({ from: sender, to, data, value });
      gasLimit = (est * this.gasBufferBps + 9999n) / 10000n;
    }
    if (!maxFeePerGas) {
      const base = block?.baseFeePerGas ?? ethers.parseUnits('1', 'gwei');
      maxFeePerGas = base * 2n;
    }

    const tx = { chainId, sender, nonce, to: ethers.getAddress(to), data, value: BigInt(value), payerData, gasLimit: BigInt(gasLimit), maxFeePerGas: BigInt(maxFeePerGas), maxPriorityFeePerGas: BigInt(maxPriorityFeePerGas), payer: this.sponsor };

    // 4. Vault: below the water level or exiting means the RPC rejects before inclusion.
    const vault = await this.vaultHealth();
    if (vault.lockedWei === 0n || vault.maxGasPriceWei === 0n) {
      return { ok: false, stage: 'SPONSOR_UNFUNDED', reason: 'SponsorUnfunded', hint: 'The sponsor has no locked balance or gas-price cap in SponsorRegistry yet, so the RPC would reject the transaction.', tx, vault };
    }
    if (vault.exiting) return { ok: false, stage: 'SPONSOR_EXITING', reason: 'SponsorExiting', tx, vault };
    if (vault.maxGasPriceWei > 0n && tx.maxFeePerGas > vault.maxGasPriceWei) {
      return { ok: false, stage: 'FEE_ABOVE_SPONSOR_CAP', reason: 'FeeAboveSponsorCap', hint: `Use maxFeePerGas <= ${vault.maxGasPriceWei}`, tx, vault };
    }

    // 5. Policy: the sponsor's own read-only decision for these exact fields.
    const decision = await this.previewDecision(tx);
    if (!decision.approved) {
      return { ok: false, stage: 'SPONSOR_WOULD_DECLINE', reason: decision.decisionName, hint: decision.hint, tx, decision, vault };
    }
    return { ok: true, stage: 'READY', tx, decision, vault };
  }

  /**
   * Prepares, signs and broadcasts. Declined or reverting calls are never broadcast, so the user
   * pays nothing for them. Set `broadcast: false` for a dry run.
   */
  async send(wallet, params, { broadcast = true, timeoutMs = 90_000 } = {}) {
    const plan = await this.prepare({ ...params, sender: wallet.address });
    if (!plan.ok) return { ...plan, broadcast: false, feeChargedToSender: false };
    const signed = signSponsoredTransaction(wallet, plan.tx);
    if (!broadcast) return { ...plan, stage: 'SIGNED_DRY_RUN', hash: signed.hash, raw: signed.raw };

    const balanceBefore = await this.provider.getBalance(wallet.address);
    await this.provider.send('eth_sendRawTransaction', [signed.raw]);
    const receipt = await this.provider.waitForTransaction(signed.hash, 1, timeoutMs).catch(() => null);
    if (!receipt) return { ...plan, stage: 'INCONCLUSIVE_TIMEOUT', hash: signed.hash };
    const balanceAfter = await this.provider.getBalance(wallet.address, receipt.blockNumber);
    const senderPaidWei = balanceBefore - balanceAfter - BigInt(params.value ?? 0n);
    return {
      ...plan,
      stage: receipt.status === 1 ? 'SPONSORED_SUCCESS' : 'INCLUDED_FAILED',
      hash: signed.hash,
      blockNumber: receipt.blockNumber,
      status: receipt.status,
      gasUsed: receipt.gasUsed,
      effectiveGasPrice: receipt.gasPrice,
      senderPaidWei,
      feeChargedToSender: senderPaidWei > 0n,
    };
  }
}
