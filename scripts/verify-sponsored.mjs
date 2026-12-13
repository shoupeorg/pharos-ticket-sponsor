// SPDX-License-Identifier: Apache-2.0
// Real 0x53 sponsored transactions through the event's ChallengeSponsor, driven by this repo's
// SponsoredClient. Shows the SDK working end to end on Atlantic and the fees it saves:
//
//   1. B control       : run(1) is sponsored. B's balance does not move; B's budget drops.
//   2. A revert guard  : run(0) would be approved and then revert, burning quota. The client
//                        refuses before signing; A's budget is identical before and after.
//   3. C decline guard : C has no budget. A declined 0x53 is still included and charged to the
//                        SENDER. The client refuses before signing; C's balance does not move.
//   4. --contrast      : sends A's run(0) anyway (bypassing the guard) to show the quota it burns.
//
//   node scripts/verify-sponsored.mjs [--broadcast] [--contrast]

import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { loadEnv, ROOT } from './env.mjs';
import { ATLANTIC, SponsoredClient, CHALLENGE_SPONSOR_DECISIONS } from '../sdk/client.js';
import { signSponsoredTransaction } from '../sdk/tx0x53.js';

loadEnv();
const broadcast = process.argv.includes('--broadcast');
const contrast = process.argv.includes('--contrast');
const CHALLENGE_SPONSOR = process.env.PHAROS_CHALLENGE_SPONSOR ?? '0xfa219F1493D5ee63cEbC266327E40F0A299D431B';
const REFERENCE_APP = process.env.VOUCHER_TARGET ?? '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983';

const provider = new ethers.JsonRpcProvider(process.env.PHAROS_RPC_URL ?? ATLANTIC.rpcUrl, undefined, { staticNetwork: true });
const wallets = {
  A: new ethers.Wallet(process.env.PRIVATE_KEY_A, provider),
  B: new ethers.Wallet(process.env.PRIVATE_KEY_B, provider),
  C: new ethers.Wallet(process.env.PRIVATE_KEY_C, provider),
};
const client = new SponsoredClient({ provider, sponsor: CHALLENGE_SPONSOR, decisions: CHALLENGE_SPONSOR_DECISIONS });
const app = new ethers.Interface(['function run(uint256)']);
const quotaIface = new ethers.Interface(['function remainingBudgetWei(address) view returns (uint256)']);

async function snapshot(addr, blockTag) {
  const [balance, budget] = await Promise.all([
    provider.getBalance(addr, blockTag),
    provider.call({ to: CHALLENGE_SPONSOR, data: quotaIface.encodeFunctionData('remainingBudgetWei', [addr]), blockTag }),
  ]);
  return { block: blockTag, balanceWei: balance.toString(), challengeBudgetWei: BigInt(budget).toString() };
}

const json = (o) => JSON.parse(JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
const steps = [];

async function guarded(label, who, n, { send }) {
  const w = wallets[who];
  const before = await snapshot(w.address, await provider.getBlockNumber());
  const result = send && broadcast
    ? await client.send(w, { to: REFERENCE_APP, data: app.encodeFunctionData('run', [n]) })
    : await client.prepare({ sender: w.address, to: REFERENCE_APP, data: app.encodeFunctionData('run', [n]) });
  const afterBlock = result.blockNumber ?? (await provider.getBlockNumber());
  const after = await snapshot(w.address, afterBlock);
  const rec = {
    step: label,
    wallet: who,
    sender: w.address,
    call: `run(${n})`,
    stage: result.stage,
    reason: result.reason ?? null,
    hint: result.hint ?? null,
    decision: result.decision ? { name: result.decision.decisionName, reserveWei: result.decision.reserveWei } : null,
    tx: result.hash ? { hash: result.hash, block: result.blockNumber, status: result.status, gasUsed: result.gasUsed, effectiveGasPrice: result.effectiveGasPrice, explorer: `${ATLANTIC.explorerUrl}/tx/${result.hash}` } : null,
    senderPaidWei: result.senderPaidWei ?? '0',
    before,
    after,
  };
  steps.push(json(rec));
  console.log(`${label}: ${result.stage}${result.reason ? ` (${result.reason})` : ''}${result.hash ? ` ${result.hash}` : ''}`);
  return rec;
}

const b = await guarded('B control: sponsored run(1)', 'B', 1, { send: true });
if (broadcast && b.stage !== 'SPONSORED_SUCCESS') throw new Error(`B control failed: ${b.stage}`);

const a = await guarded('A revert guard: run(0) refused before signing', 'A', 0, { send: true });
if (a.stage !== 'TARGET_WOULD_REVERT') throw new Error(`A guard expected TARGET_WOULD_REVERT, got ${a.stage}`);

const c = await guarded('C decline guard: run(1) with no budget refused before signing', 'C', 1, { send: true });
if (c.stage !== 'SPONSOR_WOULD_DECLINE') throw new Error(`C guard expected SPONSOR_WOULD_DECLINE, got ${c.stage}`);

if (contrast && broadcast) {
  // Bypass the guard on purpose: sign A's run(0) directly with a fixed gas limit.
  const w = wallets.A;
  const blk = await provider.getBlock('latest');
  const tx = {
    chainId: ATLANTIC.chainId,
    nonce: await provider.getTransactionCount(w.address, 'pending'),
    to: REFERENCE_APP,
    data: app.encodeFunctionData('run', [0]),
    value: 0n,
    gasLimit: 60000n,
    maxFeePerGas: (blk.baseFeePerGas ?? ethers.parseUnits('1', 'gwei')) * 2n,
    maxPriorityFeePerGas: 0n,
    payer: CHALLENGE_SPONSOR,
    payerData: '0x',
  };
  const before = await snapshot(w.address, blk.number);
  const signed = signSponsoredTransaction(w, tx);
  await provider.send('eth_sendRawTransaction', [signed.raw]);
  const receipt = await provider.waitForTransaction(signed.hash, 1, 90_000);
  const after = await snapshot(w.address, receipt.blockNumber);
  const burned = BigInt(before.challengeBudgetWei) - BigInt(after.challengeBudgetWei);
  steps.push(json({
    step: 'Contrast: A sends run(0) without the guard (approved, target reverts, quota burned)',
    wallet: 'A',
    sender: w.address,
    tx: { hash: signed.hash, block: receipt.blockNumber, status: receipt.status, gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.gasPrice, explorer: `${ATLANTIC.explorerUrl}/tx/${signed.hash}` },
    quotaBurnedWei: burned,
    senderPaidWei: BigInt(before.balanceWei) - BigInt(after.balanceWei),
    before,
    after,
  }));
  console.log(`Contrast run(0): status ${receipt.status}, quota burned ${ethers.formatEther(burned)} PROS, ${signed.hash}`);
}

const out = {
  kind: 'SponsoredClient against ChallengeSponsor (real 0x53 transactions)',
  network: { chainId: ATLANTIC.chainId.toString(), rpc: new URL(process.env.PHAROS_RPC_URL ?? ATLANTIC.rpcUrl).host },
  sponsor: CHALLENGE_SPONSOR,
  target: REFERENCE_APP,
  broadcast,
  generatedAt: new Date().toISOString(),
  steps,
};
if (broadcast) {
  fs.mkdirSync(path.join(ROOT, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'evidence/sponsored-client-onchain.json'), JSON.stringify(out, null, 2) + '\n');
  console.log('Wrote evidence/sponsored-client-onchain.json');
} else {
  console.log(JSON.stringify(out, null, 2));
}
