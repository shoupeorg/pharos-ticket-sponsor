// SPDX-License-Identifier: Apache-2.0
// Minimal voucher issuer HTTP service. Replace `eligibility` with your real anti-abuse rule.
//
//   POST /voucher   {"address":"0x..."}   -> { voucher, payerData, sponsor, chainId }
//   GET  /exposure                         -> issued budget vs the on-chain ceiling
//
// Environment: ISSUER_PRIVATE_KEY, VOUCHER_SPONSOR, VOUCHER_TARGET, VOUCHER_SELECTOR,
//              VOUCHER_BUDGET_WEI, VOUCHER_MAX_GAS, PHAROS_RPC_URL, PORT, ISSUER_API_KEY (optional)

import http from 'node:http';
import { ethers } from 'ethers';
import { VoucherIssuer, IssuerError } from './issuer.js';
import { loadEnv } from '../scripts/env.mjs';

loadEnv();
const need = (k) => {
  if (!process.env[k]) throw new Error(`Missing ${k} in environment`);
  return process.env[k];
};

const provider = new ethers.JsonRpcProvider(process.env.PHAROS_RPC_URL ?? 'https://atlantic.dplabs-internal.com', undefined, { staticNetwork: true });
const apiKey = process.env.ISSUER_API_KEY ?? '';

const issuer = new VoucherIssuer({
  wallet: new ethers.Wallet(need('ISSUER_PRIVATE_KEY')),
  provider,
  sponsor: need('VOUCHER_SPONSOR'),
  target: need('VOUCHER_TARGET'),
  selector: need('VOUCHER_SELECTOR'),
  budgetWei: BigInt(process.env.VOUCHER_BUDGET_WEI ?? ethers.parseEther('0.005')),
  maxGasLimit: BigInt(process.env.VOUCHER_MAX_GAS ?? 150000),
  // Example rule: callers must present the app's API key (your backend's session check).
  eligibility: async ({ apiKey: presented }) =>
    !apiKey || presented === apiKey ? { ok: true } : { ok: false, reason: 'Unauthorized' },
});

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
};

http
  .createServer(async (req, res) => {
    try {
      if (req.method === 'POST' && req.url === '/voucher') {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 4096) return json(res, 413, { error: 'Body too large' });
        }
        const { address } = JSON.parse(body || '{}');
        if (!ethers.isAddress(address)) return json(res, 400, { error: 'Invalid address' });
        return json(res, 200, await issuer.issue(address, { apiKey: req.headers['x-api-key'] }));
      }
      if (req.method === 'GET' && req.url === '/exposure') return json(res, 200, await issuer.exposure());
      return json(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err instanceof IssuerError) return json(res, err.code === 'NOT_ELIGIBLE' ? 403 : 409, { error: err.code, message: err.message });
      return json(res, 500, { error: 'Internal error' });
    }
  })
  .listen(Number(process.env.PORT ?? 8787), () => console.log(`Voucher issuer listening on :${process.env.PORT ?? 8787}`));
