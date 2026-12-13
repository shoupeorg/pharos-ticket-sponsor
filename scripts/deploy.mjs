// SPDX-License-Identifier: Apache-2.0
// Deploys VoucherSponsor to Pharos Atlantic, allowlists the target and records the deployment.
//
//   node scripts/deploy.mjs            # dry run: prints the plan
//   node scripts/deploy.mjs --broadcast [--out file.json]
//
// Environment (.env): PHAROS_RPC_URL, DEPLOYER_PRIVATE_KEY, ISSUER_ADDRESS (or ISSUER_PRIVATE_KEY),
//   OPERATOR_ADDRESS (defaults to deployer), VOUCHER_TARGET, MAX_SERIALS, MAX_BUDGET_WEI, MAX_GAS

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ethers } from 'ethers';
import { loadEnv, ROOT } from './env.mjs';
import { ATLANTIC } from '../sdk/client.js';

loadEnv();
const broadcast = process.argv.includes('--broadcast');
const outIdx = process.argv.indexOf('--out');
const outFile = outIdx > 0 ? process.argv[outIdx + 1] : 'atlantic-688689.json';
const env = (k, d) => process.env[k] ?? d;

const provider = new ethers.JsonRpcProvider(env('PHAROS_RPC_URL', ATLANTIC.rpcUrl), undefined, { staticNetwork: true });
const deployer = new ethers.Wallet(env('DEPLOYER_PRIVATE_KEY'), provider);
const issuer = env('ISSUER_ADDRESS') ?? new ethers.Wallet(env('ISSUER_PRIVATE_KEY')).address;
const operator = env('OPERATOR_ADDRESS', deployer.address);
const target = ethers.getAddress(env('VOUCHER_TARGET'));
const maxSerials = Number(env('MAX_SERIALS', 1000));
const maxBudgetWei = BigInt(env('MAX_BUDGET_WEI', ethers.parseEther('0.005')));
const maxGas = BigInt(env('MAX_GAS', 150000));

execFileSync('forge', ['build', '--silent'], { cwd: ROOT });
const art = JSON.parse(fs.readFileSync(path.join(ROOT, 'out/VoucherSponsor.sol/VoucherSponsor.json'), 'utf8'));

const plan = {
  network: (await provider.getNetwork()).chainId.toString(),
  deployer: deployer.address,
  registry: ATLANTIC.sponsorRegistry,
  issuer,
  operator,
  target,
  maxSerials,
  maxBudgetWei: maxBudgetWei.toString(),
  maxGas: maxGas.toString(),
  epochCeilingPros: ethers.formatEther(BigInt(maxSerials) * maxBudgetWei),
};
console.log(JSON.stringify(plan, null, 2));
if (!broadcast) {
  console.log('\nDry run. Add --broadcast to deploy.');
  process.exit(0);
}

const block = await provider.getBlock('latest');
const fee = { maxFeePerGas: (block.baseFeePerGas ?? ethers.parseUnits('1', 'gwei')) * 2n, maxPriorityFeePerGas: 0n };
const factory = new ethers.ContractFactory(art.abi, art.bytecode.object, deployer);
const sponsor = await factory.deploy(ATLANTIC.sponsorRegistry, issuer, operator, maxSerials, maxBudgetWei, maxGas, fee);
const deployTx = sponsor.deploymentTransaction();
await sponsor.waitForDeployment();
const address = await sponsor.getAddress();
console.log('VoucherSponsor:', address, 'tx', deployTx.hash);

const allowTx = await sponsor.setAllowedTarget(target, true, fee);
await allowTx.wait();
const unpauseTx = await sponsor.setPaused(false, fee);
await unpauseTx.wait();

const record = {
  ...plan,
  address,
  deployTx: deployTx.hash,
  allowTargetTx: allowTx.hash,
  unpauseTx: unpauseTx.hash,
  deployedAt: new Date().toISOString(),
  note: 'Unfunded until Track 1 funding: willPay decisions are exercised via checkPayment previews and direct self-paid willPay calls.',
};
fs.mkdirSync(path.join(ROOT, 'deployments'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'deployments', outFile), JSON.stringify(record, null, 2) + '\n');
console.log(JSON.stringify(record, null, 2));
