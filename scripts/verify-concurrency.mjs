// SPDX-License-Identifier: Apache-2.0
// Bonus: concurrent race for one remaining serial.
//
// Two different wallets (A and C) each hold a genuine voucher for the SAME serial, as if the
// issuer had one slot left and handed it out twice. Both willPay calls are pre-signed offline and
// broadcast concurrently. From the confirmed receipts we rebuild the in-block execution order
// (blockNumber, transactionIndex) and check that exactly one call was approved: the first to
// execute claims the serial, the other is declined with SerialTaken.
//
// The calls are direct, self-paid willPay calls (see verify-onchain.mjs for why that is valid
// evidence of the policy), so B and the ChallengeSponsor quotas are untouched.
//
//   node scripts/verify-concurrency.mjs [--broadcast]

import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { loadEnv, ROOT } from './env.mjs';
import { ATLANTIC } from '../sdk/client.js';
import { signVoucher, normalizeVoucher } from '../sdk/voucher.js';

loadEnv();
const broadcast = process.argv.includes('--broadcast');
const dep = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments/atlantic-688689.json'), 'utf8'));
const art = JSON.parse(fs.readFileSync(path.join(ROOT, 'out/VoucherSponsor.sol/VoucherSponsor.json'), 'utf8'));
const provider = new ethers.JsonRpcProvider(process.env.PHAROS_RPC_URL ?? ATLANTIC.rpcUrl, undefined, { staticNetwork: true });
const racers = [
  { name: 'A', wallet: new ethers.Wallet(process.env.PRIVATE_KEY_A, provider) },
  { name: 'C', wallet: new ethers.Wallet(process.env.PRIVATE_KEY_C, provider) },
];
const issuer = new ethers.Wallet(process.env.ISSUER_PRIVATE_KEY);
const sponsor = new ethers.Contract(dep.address, art.abi, provider);
const app = new ethers.Interface(['function run(uint256)']);

const chainId = (await provider.getNetwork()).chainId;
const epoch = Number(await sponsor.epoch());
const serial = Number(BigInt(ethers.hexlify(ethers.randomBytes(4))) % BigInt(dep.maxSerials));
const [holder0] = await sponsor.serialOf(epoch, serial);
if (holder0 !== ethers.ZeroAddress) throw new Error(`serial ${serial} already taken, run again`);

const block = await provider.getBlock('latest');
const fee = (block.baseFeePerGas ?? ethers.parseUnits('1', 'gwei')) * 2n;

// Pre-sign both transactions so signing and nonce lookups cannot skew dispatch.
const signed = [];
for (const r of racers) {
  const voucher = normalizeVoucher({
    sender: r.wallet.address,
    target: dep.target,
    selector: app.getFunction('run').selector,
    maxGasLimit: 100000n,
    budgetWei: ethers.parseEther('0.001'),
    epoch,
    serial,
  });
  const payerData = signVoucher(issuer, chainId, dep.address, voucher);
  const ctx = [chainId, r.wallet.address, 0n, 60000n, ethers.parseUnits('2', 'gwei'), 0n, [[dep.target, 0n, app.encodeFunctionData('run', [1])]], payerData];
  const tx = await r.wallet.populateTransaction({
    to: dep.address,
    data: sponsor.interface.encodeFunctionData('willPay', [ctx]),
    gasLimit: 200000n,
    maxFeePerGas: fee,
    maxPriorityFeePerGas: 0n,
    nonce: await provider.getTransactionCount(r.wallet.address, 'pending'),
    chainId,
    type: 2,
  });
  const raw = await r.wallet.signTransaction(tx);
  signed.push({ ...r, raw, hash: ethers.keccak256(raw) });
}

console.log(`Race for epoch ${epoch}, serial ${serial} on ${dep.address}`);
if (!broadcast) {
  console.log(JSON.stringify(signed.map((s) => ({ racer: s.name, sender: s.wallet.address, hash: s.hash })), null, 2));
  console.log('Dry run. Add --broadcast.');
  process.exit(0);
}

const sent = await Promise.allSettled(signed.map((s) => provider.send('eth_sendRawTransaction', [s.raw])));
const receipts = await Promise.all(signed.map((s) => provider.waitForTransaction(s.hash, 1, 120_000)));

const rows = signed.map((s, i) => {
  const r = receipts[i];
  const approved = r.logs.some((l) => l.address.toLowerCase() === dep.address.toLowerCase() && sponsor.interface.parseLog(l)?.name === 'VoucherCharged');
  return {
    racer: s.name,
    sender: s.wallet.address,
    broadcast: sent[i].status,
    hash: s.hash,
    block: r.blockNumber,
    transactionIndex: r.index,
    status: r.status,
    approved,
    explorer: `${ATLANTIC.explorerUrl}/tx/${s.hash}`,
  };
});
rows.sort((a, b) => a.block - b.block || a.transactionIndex - b.transactionIndex);
const lastBlock = Math.max(...rows.map((r) => r.block));
const [holder] = await sponsor.serialOf(epoch, serial, { blockTag: lastBlock });
const approvedCount = rows.filter((r) => r.approved).length;
const winner = rows.find((r) => r.approved);

const out = {
  kind: 'Bonus: concurrent race for one VoucherSponsor serial',
  sponsor: dep.address,
  epoch,
  serial,
  executionOrder: rows,
  approvedCount,
  serialHolderAfter: { block: lastBlock, holder },
  firstExecutedWon: rows[0].approved,
  pass: approvedCount === 1 && winner && holder === winner.sender && rows[0].approved,
  generatedAt: new Date().toISOString(),
};
console.log(JSON.stringify(out, null, 2));
if (!out.pass) throw new Error('Race check failed');
fs.writeFileSync(path.join(ROOT, 'evidence/voucher-concurrency-race.json'), JSON.stringify(out, null, 2) + '\n');
console.log('Wrote evidence/voucher-concurrency-race.json');
