// SPDX-License-Identifier: Apache-2.0
// Voucher encoding and signing for VoucherSponsor.
//
// payerData layout (289 bytes):
//   abi.encode(sender, target, selector, maxGasLimit, budgetWei, epoch, serial) ++ r ++ s ++ v

import { ethers } from 'ethers';

export const PAYER_DATA_LENGTH = 289;

export const VOUCHER_TYPES = {
  Voucher: [
    { name: 'sender', type: 'address' },
    { name: 'target', type: 'address' },
    { name: 'selector', type: 'bytes4' },
    { name: 'maxGasLimit', type: 'uint64' },
    { name: 'budgetWei', type: 'uint96' },
    { name: 'epoch', type: 'uint32' },
    { name: 'serial', type: 'uint32' },
  ],
};

const FIELD_TYPES = ['address', 'address', 'bytes4', 'uint64', 'uint96', 'uint32', 'uint32'];

export function voucherDomain(chainId, sponsorAddress) {
  return {
    name: 'VoucherSponsor',
    version: '1',
    chainId: BigInt(chainId),
    verifyingContract: ethers.getAddress(sponsorAddress),
  };
}

/** Normalises a voucher object so every field has its canonical type. */
export function normalizeVoucher(v) {
  const selector = ethers.dataSlice(ethers.zeroPadBytes(v.selector, 4), 0, 4);
  return {
    sender: ethers.getAddress(v.sender),
    target: ethers.getAddress(v.target),
    selector,
    maxGasLimit: BigInt(v.maxGasLimit),
    budgetWei: BigInt(v.budgetWei),
    epoch: Number(v.epoch),
    serial: Number(v.serial),
  };
}

/** EIP-712 digest, identical to VoucherSponsor.voucherDigest(). */
export function voucherDigest(chainId, sponsorAddress, voucher) {
  return ethers.TypedDataEncoder.hash(voucherDomain(chainId, sponsorAddress), VOUCHER_TYPES, normalizeVoucher(voucher));
}

/**
 * Signs a voucher with the issuer key and returns the payerData bytes to put in a 0x53 transaction.
 * The signature is normalised to low-s and v in {27, 28}, which the contract requires.
 */
export function signVoucher(issuerWallet, chainId, sponsorAddress, voucher) {
  const v = normalizeVoucher(voucher);
  const digest = voucherDigest(chainId, sponsorAddress, v);
  const sig = ethers.Signature.from(issuerWallet.signingKey.sign(digest));
  return encodePayerData(v, sig);
}

export function encodePayerData(voucher, signature) {
  const v = normalizeVoucher(voucher);
  const sig = ethers.Signature.from(signature);
  const head = ethers.AbiCoder.defaultAbiCoder().encode(FIELD_TYPES, [
    v.sender,
    v.target,
    v.selector,
    v.maxGasLimit,
    v.budgetWei,
    v.epoch,
    v.serial,
  ]);
  return ethers.concat([head, sig.r, sig.s, ethers.toBeHex(sig.v, 1)]);
}

/** Decodes payerData back into the voucher and signature. Throws if the length is wrong. */
export function decodePayerData(payerData) {
  const bytes = ethers.getBytes(payerData);
  if (bytes.length !== PAYER_DATA_LENGTH) {
    throw new Error(`payerData must be ${PAYER_DATA_LENGTH} bytes, got ${bytes.length}`);
  }
  const [sender, target, selector, maxGasLimit, budgetWei, epoch, serial] = ethers.AbiCoder.defaultAbiCoder().decode(
    FIELD_TYPES,
    bytes.slice(0, 224)
  );
  return {
    voucher: normalizeVoucher({ sender, target, selector, maxGasLimit, budgetWei, epoch, serial }),
    signature: {
      r: ethers.hexlify(bytes.slice(224, 256)),
      s: ethers.hexlify(bytes.slice(256, 288)),
      v: bytes[288],
    },
  };
}

/** Recovers the address that signed a payerData voucher. */
export function recoverIssuer(chainId, sponsorAddress, payerData) {
  const { voucher, signature } = decodePayerData(payerData);
  return ethers.recoverAddress(voucherDigest(chainId, sponsorAddress, voucher), signature);
}
