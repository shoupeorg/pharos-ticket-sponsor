// SPDX-License-Identifier: Apache-2.0
// Operator actions. Run `advance` from a scheduler (for example once a day) to expire vouchers.
//
//   node scripts/keeper.mjs advance [--broadcast]   # start a new epoch
//   node scripts/keeper.mjs pause   [--broadcast]   # emergency stop
//
// Environment: OPERATOR_PRIVATE_KEY (or DEPLOYER_PRIVATE_KEY), PHAROS_RPC_URL

import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { loadEnv, ROOT } from './env.mjs';
import { ATLANTIC } from '../sdk/client.js';

loadEnv();
const [action] = process.argv.slice(2);
const broadcast = process.argv.includes('--broadcast');
const dep = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments/atlantic-688689.json'), 'utf8'));
const provider = new ethers.JsonRpcProvider(process.env.PHAROS_RPC_URL ?? ATLANTIC.rpcUrl, undefined, { staticNetwork: true });
const operator = new ethers.Wallet(process.env.OPERATOR_PRIVATE_KEY ?? process.env.DEPLOYER_PRIVATE_KEY, provider);
const sponsor = new ethers.Contract(dep.address, ['function epoch() view returns (uint32)', 'function advanceEpoch()', 'function setPaused(bool)'], operator);

if (!['advance', 'pause'].includes(action)) {
  console.error('Usage: node scripts/keeper.mjs <advance|pause> [--broadcast]');
  process.exit(1);
}
console.log(`Sponsor ${dep.address}, current epoch ${await sponsor.epoch()}`);
if (!broadcast) {
  console.log(`Dry run: would ${action}. Add --broadcast.`);
  process.exit(0);
}
const tx = action === 'advance' ? await sponsor.advanceEpoch() : await sponsor.setPaused(true);
const r = await tx.wait();
console.log(`${action} done in block ${r.blockNumber}: ${ATLANTIC.explorerUrl}/tx/${r.hash}`);
if (action === 'advance') console.log(`New epoch ${await sponsor.epoch()}. Every older voucher is now void.`);
