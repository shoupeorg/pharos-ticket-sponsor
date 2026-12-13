// SPDX-License-Identifier: Apache-2.0
// VoucherIssuer: the backend half of VoucherSponsor.
//
// It decides who gets gas (your eligibility rule), hands out serials without reusing them, and
// refuses to sign anything the contract would decline anyway. The contract enforces the hard caps
// on-chain; the issuer keeps honest bookkeeping so real users never collide on a serial.

import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { signVoucher, normalizeVoucher } from '../sdk/voucher.js';

const sponsorReadIface = new ethers.Interface([
  'function epoch() view returns (uint32)',
  'function issuer() view returns (address)',
  'function maxSerialsPerEpoch() view returns (uint32)',
  'function maxBudgetPerVoucherWei() view returns (uint96)',
  'function maxGasLimitPerTx() view returns (uint64)',
  'function allowedTarget(address) view returns (bool)',
  'function paused() view returns (bool)',
]);

export class IssuerError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class VoucherIssuer {
  /**
   * @param {object} opts
   * @param {ethers.Wallet} opts.wallet           Issuer key (must equal the sponsor's `issuer`).
   * @param {ethers.Provider} opts.provider
   * @param {string} opts.sponsor                 VoucherSponsor address.
   * @param {string} opts.target                  Contract the vouchers may call.
   * @param {string} opts.selector                Function selector the vouchers may call.
   * @param {bigint} opts.budgetWei               Default budget per voucher.
   * @param {bigint} opts.maxGasLimit             Gas-limit cap per transaction.
   * @param {string} [opts.stateDir]              Where serial bookkeeping is persisted.
   * @param {(req:object)=>Promise<{ok:boolean, reason?:string, budgetWei?:bigint}>} [opts.eligibility]
   *        Your anti-abuse rule: login, captcha, NFT ownership, account age... It may also return a
   *        smaller budget for new or low-trust users.
   */
  constructor(opts) {
    this.wallet = opts.wallet;
    this.provider = opts.provider;
    this.sponsor = ethers.getAddress(opts.sponsor);
    this.target = ethers.getAddress(opts.target);
    this.selector = opts.selector;
    this.budgetWei = BigInt(opts.budgetWei);
    this.maxGasLimit = BigInt(opts.maxGasLimit);
    this.stateDir = opts.stateDir ?? path.resolve('issuer-state');
    this.eligibility = opts.eligibility ?? (async () => ({ ok: true }));
    fs.mkdirSync(this.stateDir, { recursive: true });
  }

  async _read(fn, args = []) {
    const raw = await this.provider.call({ to: this.sponsor, data: sponsorReadIface.encodeFunctionData(fn, args) });
    return sponsorReadIface.decodeFunctionResult(fn, raw)[0];
  }

  /** Live sponsor configuration. Read on every issue so caps and epoch are never stale. */
  async sponsorConfig() {
    const [epoch, issuer, maxSerials, maxBudget, maxGas, targetAllowed, paused, network] = await Promise.all([
      this._read('epoch'),
      this._read('issuer'),
      this._read('maxSerialsPerEpoch'),
      this._read('maxBudgetPerVoucherWei'),
      this._read('maxGasLimitPerTx'),
      this._read('allowedTarget', [this.target]),
      this._read('paused'),
      this.provider.getNetwork(),
    ]);
    return {
      chainId: network.chainId,
      epoch: Number(epoch),
      issuer: ethers.getAddress(issuer),
      maxSerials: Number(maxSerials),
      maxBudgetWei: BigInt(maxBudget),
      maxGasLimit: BigInt(maxGas),
      targetAllowed,
      paused,
    };
  }

  _statePath(epoch) {
    return path.join(this.stateDir, `epoch-${epoch}.json`);
  }

  _loadState(epoch) {
    try {
      return JSON.parse(fs.readFileSync(this._statePath(epoch), 'utf8'));
    } catch {
      return { epoch, nextSerial: 0, issued: {} };
    }
  }

  _saveState(state) {
    const file = this._statePath(state.epoch);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
  }

  /**
   * Issues (or re-issues) a voucher for `sender`. One serial per wallet per epoch: asking again
   * returns the same serial with a fresh signature, so a user can never hold two serials.
   */
  async issue(sender, request = {}) {
    sender = ethers.getAddress(sender);
    const cfg = await this.sponsorConfig();
    if (cfg.paused) throw new IssuerError('SPONSOR_PAUSED', 'Sponsor is paused');
    if (cfg.issuer !== this.wallet.address) throw new IssuerError('ISSUER_KEY_MISMATCH', 'This key is not the sponsor issuer');
    if (!cfg.targetAllowed) throw new IssuerError('TARGET_NOT_ALLOWED', 'Target is not allowlisted on the sponsor');

    const verdict = await this.eligibility({ sender, ...request });
    if (!verdict?.ok) throw new IssuerError('NOT_ELIGIBLE', verdict?.reason ?? 'Not eligible');

    let budgetWei = BigInt(verdict.budgetWei ?? this.budgetWei);
    if (budgetWei > cfg.maxBudgetWei) budgetWei = cfg.maxBudgetWei;
    const maxGasLimit = this.maxGasLimit < cfg.maxGasLimit ? this.maxGasLimit : cfg.maxGasLimit;

    const state = this._loadState(cfg.epoch);
    let serial = state.issued[sender]?.serial;
    if (serial === undefined) {
      if (state.nextSerial >= cfg.maxSerials) {
        throw new IssuerError('EPOCH_SOLD_OUT', `All ${cfg.maxSerials} serials of epoch ${cfg.epoch} are issued`);
      }
      serial = state.nextSerial++;
      state.issued[sender] = { serial, budgetWei: budgetWei.toString(), at: new Date().toISOString() };
      this._saveState(state);
    } else {
      budgetWei = BigInt(state.issued[sender].budgetWei);
    }

    const voucher = normalizeVoucher({
      sender,
      target: this.target,
      selector: this.selector,
      maxGasLimit,
      budgetWei,
      epoch: cfg.epoch,
      serial,
    });
    const payerData = signVoucher(this.wallet, cfg.chainId, this.sponsor, voucher);
    return { voucher, payerData, sponsor: this.sponsor, chainId: cfg.chainId };
  }

  /** Worst-case cost of the current epoch, from the issuer's own books. */
  async exposure() {
    const cfg = await this.sponsorConfig();
    const state = this._loadState(cfg.epoch);
    const issuedWei = Object.values(state.issued).reduce((sum, e) => sum + BigInt(e.budgetWei), 0n);
    return {
      epoch: cfg.epoch,
      serialsIssued: state.nextSerial,
      maxSerials: cfg.maxSerials,
      issuedBudgetWei: issuedWei,
      onChainCeilingWei: BigInt(cfg.maxSerials) * cfg.maxBudgetWei,
    };
  }
}
