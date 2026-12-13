#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// pharos-voucher: command-line companion for VoucherSponsor on Pharos Atlantic.
//
//   npx github:shoupeorg/pharos-voucher-sponsor status <sponsor>
//   npx github:shoupeorg/pharos-voucher-sponsor preview --sponsor <addr> --from <addr> --to <addr> --data <hex> --payer-data <hex>
//   npx github:shoupeorg/pharos-voucher-sponsor decode <payerData>

import { ethers } from 'ethers';
import { SponsoredClient, ATLANTIC } from '../sdk/client.js';
import { decodePayerData, recoverIssuer } from '../sdk/voucher.js';

const SPONSOR_ABI = [
  'function epoch() view returns (uint32)',
  'function issuer() view returns (address)',
  'function paused() view returns (bool)',
  'function maxSerialsPerEpoch() view returns (uint32)',
  'function maxBudgetPerVoucherWei() view returns (uint96)',
  'function maxGasLimitPerTx() view returns (uint64)',
  'function epochExposureCapWei() view returns (uint256)',
];

const HELP = `pharos-voucher: VoucherSponsor tools for Pharos Atlantic (chain ID 688689)

Commands
  status <sponsor>                 Config, per-epoch ceiling and vault health of a sponsor
  preview --sponsor <addr>         The sponsor's live decision for an exact transaction
          --from <addr> --to <addr> --data <hex> --payer-data <hex>
          [--gas-limit 60000] [--max-fee-gwei 2]
  decode <payerData>               Decode a 289-byte voucher and show its fields

Options
  --rpc <url>                      RPC endpoint (default ${ATLANTIC.rpcUrl})
  --json                           Machine-readable output

Docs: https://github.com/shoupeorg/pharos-voucher-sponsor`;

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else out[key] = argv[++i];
    } else out._.push(a);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const [cmd, ...rest] = args._;
const rpcUrl = args.rpc ?? ATLANTIC.rpcUrl;
const provider = new ethers.JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
const asJson = Boolean(args.json);

const print = (obj, lines) => {
  if (asJson) console.log(JSON.stringify(obj, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  else console.log(lines.join('\n'));
};

function need(value, name) {
  if (!value || value === true) {
    console.error(`Missing ${name}. Run with --help.`);
    process.exit(2);
  }
  return value;
}

async function status(address) {
  const sponsor = new ethers.Contract(ethers.getAddress(address), SPONSOR_ABI, provider);
  const client = new SponsoredClient({ provider, sponsor: sponsor.target });
  const [epoch, issuer, paused, serials, budget, gas, ceiling, vault] = await Promise.all([
    sponsor.epoch(), sponsor.issuer(), sponsor.paused(), sponsor.maxSerialsPerEpoch(), sponsor.maxBudgetPerVoucherWei(),
    sponsor.maxGasLimitPerTx(), sponsor.epochExposureCapWei(), client.vaultHealth(),
  ]);
  const data = { sponsor: sponsor.target, epoch: Number(epoch), issuer, paused, maxSerialsPerEpoch: Number(serials), maxBudgetPerVoucherWei: budget, maxGasLimitPerTx: gas, epochCeilingWei: ceiling, vault };
  print(data, [
    `Sponsor        ${sponsor.target}`,
    `State          ${paused ? 'PAUSED' : 'ACTIVE'} · epoch ${epoch}`,
    `Issuer         ${issuer}`,
    `Ceiling        ${serials} serials × ${ethers.formatEther(budget)} PROS = ${ethers.formatEther(ceiling)} PROS per epoch`,
    `Gas-limit cap  ${gas}`,
    `Vault          ${ethers.formatEther(vault.lockedWei)} PROS locked · cap ${ethers.formatUnits(vault.maxGasPriceWei, 'gwei')} gwei${vault.exiting ? ' · EXITING' : ''}`,
    `Explorer       ${ATLANTIC.explorerUrl}/address/${sponsor.target}`,
  ]);
}

async function preview() {
  const sponsor = need(args.sponsor, '--sponsor');
  const from = need(args.from, '--from');
  const to = need(args.to, '--to');
  const client = new SponsoredClient({ provider, sponsor });
  const tx = {
    sender: from,
    nonce: await provider.getTransactionCount(from, 'pending'),
    to,
    data: args.data && args.data !== true ? args.data : '0x',
    gasLimit: BigInt(args['gas-limit'] ?? 60000),
    maxFeePerGas: ethers.parseUnits(String(args['max-fee-gwei'] ?? 2), 'gwei'),
    payerData: args['payer-data'] && args['payer-data'] !== true ? args['payer-data'] : '0x',
  };
  const block = await provider.getBlockNumber();
  const d = await client.previewDecision(tx, block);
  const sim = await client.simulateTarget({ sender: from, to, data: tx.data }, block);
  print({ block, decision: d.decisionName, approved: d.approved, hint: d.hint, reserveWei: d.reserveWei, remainingWei: d.remainingWei, targetSimulates: sim.ok }, [
    `Block          ${block}`,
    `Decision       ${d.decisionName}${d.approved ? ' ✓' : ' ×'}`,
    ...(d.hint ? [`Hint           ${d.hint}`] : []),
    `Reserve        ${ethers.formatEther(d.reserveWei)} PROS`,
    `Target call    ${sim.ok ? 'simulates OK' : 'REVERTS: would burn quota if sent'}`,
  ]);
  process.exitCode = d.approved && sim.ok ? 0 : 1;
}

function decode(payerData) {
  const { voucher, signature } = decodePayerData(need(payerData, '<payerData>'));
  const sponsor = args.sponsor && args.sponsor !== true ? args.sponsor : null;
  const signer = sponsor ? recoverIssuer(ATLANTIC.chainId, sponsor, payerData) : null;
  print({ voucher, signature, signer }, [
    `Sender         ${voucher.sender}`,
    `Target         ${voucher.target} · selector ${voucher.selector}`,
    `Max gas limit  ${voucher.maxGasLimit}`,
    `Budget         ${ethers.formatEther(voucher.budgetWei)} PROS`,
    `Epoch · serial ${voucher.epoch} · ${voucher.serial}`,
    ...(signer ? [`Signed by      ${signer}`] : ['Signed by      (pass --sponsor <addr> to recover the signer)']),
  ]);
}

try {
  if (!cmd || args.help || cmd === 'help') console.log(HELP);
  else if (cmd === 'status') await status(need(rest[0], '<sponsor>'));
  else if (cmd === 'preview') await preview();
  else if (cmd === 'decode') decode(rest[0]);
  else {
    console.error(`Unknown command "${cmd}".\n\n${HELP}`);
    process.exitCode = 2;
  }
} catch (err) {
  console.error(`Error: ${err.shortMessage ?? err.message}`);
  process.exitCode = 1;
}
