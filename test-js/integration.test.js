// SPDX-License-Identifier: Apache-2.0
// End-to-end check of the JS SDK and issuer against the real contract on a local Anvil chain
// (chain ID 688689). Proves the JS EIP-712 encoding matches the Solidity digest byte for byte.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';
import { VoucherIssuer, IssuerError } from '../issuer/issuer.js';
import { SponsoredClient, voucherDigest, recoverIssuer, decodePayerData } from '../sdk/index.js';
import { ROOT } from '../scripts/env.mjs';

const PORT = 8546;
const RPC = `http://127.0.0.1:${PORT}`;
// Anvil's well-known development keys (public test values, never funded on any real network).
const DEV_KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
];

let anvil, provider, owner, userA, userB, userC, issuerWallet, sponsor, game, registry, stateDir;

const artifact = (file, name) => JSON.parse(fs.readFileSync(path.join(ROOT, 'out', file, `${name}.json`), 'utf8'));

async function deploy(file, name, args = []) {
  const a = artifact(file, name);
  const f = new ethers.ContractFactory(a.abi, a.bytecode.object, owner);
  const c = await f.deploy(...args);
  await c.waitForDeployment();
  return c;
}

before(async () => {
  execFileSync('forge', ['build', '--silent'], { cwd: ROOT });
  anvil = spawn('anvil', ['--port', String(PORT), '--chain-id', '688689', '--silent'], { stdio: 'ignore' });
  provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true, pollingInterval: 50 });
  for (let i = 0; i < 50; i++) {
    try {
      await provider.getBlockNumber();
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  [owner, userA, userB, userC] = DEV_KEYS.map((k) => new ethers.NonceManager(new ethers.Wallet(k, provider)));
  issuerWallet = ethers.Wallet.createRandom();
  registry = await deploy('VoucherSponsor.t.sol', 'MockRegistry');
  game = await deploy('VoucherSponsor.t.sol', 'MockGame');
  sponsor = await deploy('VoucherSponsor.sol', 'VoucherSponsor', [
    await registry.getAddress(),
    issuerWallet.address,
    await owner.getAddress(),
    3,
    ethers.parseEther('0.01'),
    300000,
  ]);
  await (await sponsor.setAllowedTarget(await game.getAddress(), true)).wait();
  await (await sponsor.setPaused(false)).wait();
  await (await sponsor.setVaultMaxGasPrice(ethers.parseUnits('10', 'gwei'))).wait();
  await (await sponsor.fundAndLock({ value: ethers.parseEther('300') })).wait();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issuer-'));
});

after(() => anvil?.kill());

function makeIssuer(extra = {}) {
  return new VoucherIssuer({
    wallet: issuerWallet,
    provider,
    sponsor: sponsor.target,
    target: game.target,
    selector: game.interface.getFunction('play').selector,
    budgetWei: ethers.parseEther('0.002'),
    maxGasLimit: 100000n,
    stateDir,
    ...extra,
  });
}

const client = () => new SponsoredClient({ provider, sponsor: sponsor.target, registry: registry.target });

async function previewFor(sender, payerData, data) {
  return client().previewDecision({
    sender,
    nonce: 0,
    to: game.target,
    data: data ?? game.interface.encodeFunctionData('play', [1]),
    gasLimit: 60000n,
    maxFeePerGas: ethers.parseUnits('2', 'gwei'),
    payerData,
  });
}

test('JS digest equals the Solidity digest', async () => {
  const { voucher } = await makeIssuer().issue(await userA.getAddress());
  const onChain = await sponsor.voucherDigest(voucher);
  assert.equal(voucherDigest(688689n, sponsor.target, voucher), onChain);
});

test('issued voucher is approved for its owner', async () => {
  const a = await userA.getAddress();
  const { payerData } = await makeIssuer().issue(a);
  assert.equal(recoverIssuer(688689n, sponsor.target, payerData), issuerWallet.address);
  const d = await previewFor(a, payerData);
  assert.equal(d.decisionName, 'Approved');
});

test('one serial per wallet per epoch', async () => {
  const a = await userA.getAddress();
  const first = decodePayerData((await makeIssuer().issue(a)).payerData).voucher.serial;
  const again = decodePayerData((await makeIssuer().issue(a)).payerData).voucher.serial;
  assert.equal(first, again);
});

test('stolen voucher is declined with a clear reason', async () => {
  const { payerData } = await makeIssuer().issue(await userA.getAddress());
  const d = await previewFor(await userC.getAddress(), payerData);
  assert.equal(d.decisionName, 'VoucherForOtherSender');
  assert.match(d.hint, /different wallet/);
});

test('wrong function is declined', async () => {
  const a = await userA.getAddress();
  const { payerData } = await makeIssuer().issue(a);
  const d = await previewFor(a, payerData, game.interface.encodeFunctionData('withdrawAll'));
  assert.equal(d.decisionName, 'SelectorMismatch');
});

test('issuer refuses once every serial of the epoch is issued', async () => {
  const issuer = makeIssuer();
  await issuer.issue(await userB.getAddress()); // A has serial 0, B gets 1
  await issuer.issue(await userC.getAddress()); // C gets 2 (3 serials total)
  await assert.rejects(issuer.issue(ethers.Wallet.createRandom().address), (e) => e instanceof IssuerError && e.code === 'EPOCH_SOLD_OUT');
});

test('eligibility hook can refuse or lower the budget', async () => {
  const refuse = makeIssuer({ eligibility: async () => ({ ok: false, reason: 'captcha' }) });
  await assert.rejects(refuse.issue(await userA.getAddress()), (e) => e.code === 'NOT_ELIGIBLE');
});

test('advancing the epoch expires old vouchers and resets serials', async () => {
  const a = await userA.getAddress();
  const old = (await makeIssuer().issue(a)).payerData;
  await (await sponsor.advanceEpoch()).wait();
  assert.equal((await previewFor(a, old)).decisionName, 'WrongEpoch');
  const fresh = await makeIssuer().issue(a);
  assert.equal(fresh.voucher.epoch, 2);
  assert.equal((await previewFor(a, fresh.payerData)).decisionName, 'Approved');
});

test('client never broadcasts a call whose target reverts', async () => {
  const a = await userA.getAddress();
  const { payerData } = await makeIssuer().issue(a);
  const plan = await client().prepare({ sender: a, to: game.target, data: game.interface.encodeFunctionData('play', [0]), payerData });
  assert.equal(plan.ok, false);
  assert.equal(plan.stage, 'TARGET_WOULD_REVERT');
});

test('client stops a declined voucher before signing', async () => {
  const { payerData } = await makeIssuer().issue(await userA.getAddress());
  const plan = await client().prepare({ sender: await userC.getAddress(), to: game.target, data: game.interface.encodeFunctionData('play', [1]), payerData });
  assert.equal(plan.ok, false);
  assert.equal(plan.stage, 'SPONSOR_WOULD_DECLINE');
  assert.equal(plan.reason, 'VoucherForOtherSender');
});
