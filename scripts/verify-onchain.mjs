// SPDX-License-Identifier: Apache-2.0
// On-chain boundary verification for the deployed VoucherSponsor policy.
//
// willPay only trusts ctx.sender == msg.sender, so a wallet may call it directly (self-paid) to
// describe itself. That runs the exact policy and storage writes the node would run, which lets us
// prove each boundary with receipts and state reads at stated block heights, before the sponsor
// is funded. Every step records: the read-only preview, the receipt, the VoucherCharged log (or its
// absence) and serialOf(epoch, serial) before and after.
//
//   node scripts/verify-onchain.mjs              # preview only
//   node scripts/verify-onchain.mjs --broadcast  # send and write evidence/voucher-policy-onchain.json
//
// Uses wallets A (approved path) and C (attacker paths). B is never touched, so its clean
// ChallengeSponsor control stays intact.

import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { loadEnv, ROOT } from './env.mjs';
import { ATLANTIC, SponsoredClient } from '../sdk/client.js';
import { signVoucher, normalizeVoucher } from '../sdk/voucher.js';

loadEnv();
const broadcast = process.argv.includes('--broadcast');
const dep = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments/atlantic-688689.json'), 'utf8'));
const art = JSON.parse(fs.readFileSync(path.join(ROOT, 'out/VoucherSponsor.sol/VoucherSponsor.json'), 'utf8'));
const provider = new ethers.JsonRpcProvider(process.env.PHAROS_RPC_URL ?? ATLANTIC.rpcUrl, undefined, { staticNetwork: true });
const A = new ethers.Wallet(process.env.PRIVATE_KEY_A, provider);
const C = new ethers.Wallet(process.env.PRIVATE_KEY_C, provider);
const issuer = new ethers.Wallet(process.env.ISSUER_PRIVATE_KEY);
const forger = ethers.Wallet.createRandom();
const sponsor = new ethers.Contract(dep.address, art.abi, provider);
const client = new SponsoredClient({ provider, sponsor: dep.address });
const appIface = new ethers.Interface(['function run(uint256)']);
const RUN_SELECTOR = appIface.getFunction('run').selector;
const CTX_GAS = 60000n;
const CTX_FEE = ethers.parseUnits('2', 'gwei');

const chainId = (await provider.getNetwork()).chainId;
const epoch = Number(await sponsor.epoch());
// A serial unique to this run, so the script can be re-run in the same epoch.
const serial = Number(BigInt(ethers.hexlify(ethers.randomBytes(4))) % BigInt(dep.maxSerials));

const voucherFor = (sender, signer = issuer, overrides = {}) => {
  const v = normalizeVoucher({
    sender,
    target: dep.target,
    selector: RUN_SELECTOR,
    maxGasLimit: 100000n,
    budgetWei: ethers.parseEther('0.001'),
    epoch,
    serial,
    ...overrides,
  });
  return { voucher: v, payerData: signVoucher(signer, chainId, dep.address, v) };
};

const ctxFor = (sender, payerData) => [
  chainId,
  sender,
  0n,
  CTX_GAS,
  CTX_FEE,
  0n,
  [[dep.target, 0n, appIface.encodeFunctionData('run', [1])]],
  payerData,
];

const seat = async (blockTag) => {
  const [holder, spentWei] = await sponsor.serialOf(epoch, serial, { blockTag });
  return { holder, spentWei: spentWei.toString() };
};

async function step(name, wallet, payerData, expected) {
  const blockBefore = await provider.getBlockNumber();
  const preview = await client.previewDecision(
    { sender: wallet.address, nonce: 0, to: dep.target, data: appIface.encodeFunctionData('run', [1]), gasLimit: CTX_GAS, maxFeePerGas: CTX_FEE, payerData },
    blockBefore
  );
  const record = {
    step: name,
    sender: wallet.address,
    expectedDecision: expected,
    preview: { block: blockBefore, decision: preview.decisionName, reserveWei: preview.reserveWei.toString() },
    serialBefore: { block: blockBefore, ...(await seat(blockBefore)) },
  };
  if (broadcast && preview.decisionName !== expected) throw new Error(`${name}: preview ${preview.decisionName}, expected ${expected}`);
  if (!broadcast) return record;

  const block = await provider.getBlock('latest');
  const tx = await sponsor.connect(wallet).willPay(ctxFor(wallet.address, payerData), {
    gasLimit: 200000n,
    maxFeePerGas: (block.baseFeePerGas ?? ethers.parseUnits('1', 'gwei')) * 2n,
    maxPriorityFeePerGas: 0n,
  });
  const receipt = await tx.wait();
  const charged = receipt.logs
    .filter((l) => l.address.toLowerCase() === dep.address.toLowerCase())
    .map((l) => sponsor.interface.parseLog(l))
    .filter((l) => l?.name === 'VoucherCharged')
    .map((l) => ({ sender: l.args.sender, epoch: Number(l.args.epoch), serial: Number(l.args.serial), reservedWei: l.args.reservedWei.toString(), spentWei: l.args.spentWei.toString() }));
  record.tx = {
    hash: receipt.hash,
    block: receipt.blockNumber,
    status: receipt.status,
    explorer: `${ATLANTIC.explorerUrl}/tx/${receipt.hash}`,
    voucherChargedLogs: charged,
  };
  record.serialAfter = { block: receipt.blockNumber, ...(await seat(receipt.blockNumber)) };
  record.policyApproved = charged.length === 1;
  if ((expected === 'Approved') !== record.policyApproved) throw new Error(`${name}: on-chain outcome does not match`);
  return record;
}

const a = voucherFor(A.address);
const steps = [];
steps.push(await step('A uses its own valid voucher (approved, serial claimed)', A, a.payerData, 'Approved'));
steps.push(await step('C replays A\'s voucher bytes (identity isolation)', C, a.payerData, 'VoucherForOtherSender'));
steps.push(await step('C presents a voucher signed by an unknown key (forgery)', C, voucherFor(C.address, forger).payerData, 'BadSignature'));
steps.push(await step('C holds a genuine voucher for the serial A already owns (serial isolation)', C, voucherFor(C.address).payerData, 'SerialTaken'));
steps.push(await step('C asks for a budget above the on-chain cap, even with a genuine signature', C, voucherFor(C.address, issuer, { serial: (serial + 1) % dep.maxSerials, budgetWei: BigInt(dep.maxBudgetWei) + 1n }).payerData, 'BudgetAboveCap'));

const out = {
  kind: 'VoucherSponsor on-chain policy boundaries (direct self-paid willPay calls)',
  network: { chainId: chainId.toString(), rpc: new URL(process.env.PHAROS_RPC_URL ?? ATLANTIC.rpcUrl).host },
  sponsor: dep.address,
  issuer: issuer.address,
  epoch,
  serial,
  broadcast,
  generatedAt: new Date().toISOString(),
  steps,
};
console.log(JSON.stringify(out, null, 2));
if (broadcast) {
  fs.mkdirSync(path.join(ROOT, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'evidence/voucher-policy-onchain.json'), JSON.stringify(out, null, 2) + '\n');
  console.log('\nWrote evidence/voucher-policy-onchain.json');
}
