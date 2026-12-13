// SPDX-License-Identifier: Apache-2.0
// Prints the deployed sponsor's configuration, exposure ceiling and vault health.
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { loadEnv, ROOT } from './env.mjs';
import { ATLANTIC, SponsoredClient } from '../sdk/client.js';

loadEnv();
const dep = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments/atlantic-688689.json'), 'utf8'));
const art = JSON.parse(fs.readFileSync(path.join(ROOT, 'out/VoucherSponsor.sol/VoucherSponsor.json'), 'utf8'));
const provider = new ethers.JsonRpcProvider(process.env.PHAROS_RPC_URL ?? ATLANTIC.rpcUrl, undefined, { staticNetwork: true });
const s = new ethers.Contract(dep.address, art.abi, provider);
const vault = await new SponsoredClient({ provider, sponsor: dep.address }).vaultHealth();
const [epoch, issuer, paused, serials, budget, gas, ceiling, allowed] = await Promise.all([
  s.epoch(), s.issuer(), s.paused(), s.maxSerialsPerEpoch(), s.maxBudgetPerVoucherWei(), s.maxGasLimitPerTx(), s.epochExposureCapWei(), s.allowedTarget(dep.target),
]);
console.log(JSON.stringify({
  sponsor: dep.address,
  explorer: `${ATLANTIC.explorerUrl}/address/${dep.address}`,
  epoch: Number(epoch),
  issuer,
  paused,
  maxSerialsPerEpoch: Number(serials),
  maxBudgetPerVoucherPros: ethers.formatEther(budget),
  maxGasLimitPerTx: gas.toString(),
  epochCeilingPros: ethers.formatEther(ceiling),
  target: dep.target,
  targetAllowed: allowed,
  vault: { lockedPros: ethers.formatEther(vault.lockedWei), maxGasPriceGwei: ethers.formatUnits(vault.maxGasPriceWei, 'gwei'), exiting: vault.exiting },
}, null, 2));
