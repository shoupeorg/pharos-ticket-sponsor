// SPDX-License-Identifier: Apache-2.0
// Browser demo of VoucherSponsor on Pharos Atlantic. Uses the same SDK modules as the Node scripts.

import { ethers } from 'ethers';
import { SponsoredClient, ATLANTIC } from '../sdk/client.js';
import { signVoucher, normalizeVoucher } from '../sdk/voucher.js';

const DEMO = {
  sponsor: '0x79c557ecce298219dA251631DA34175D047a7Be6',
  target: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983', // ReferenceApp: run(n) succeeds for n > 0
  // Public on purpose: the point of the demo is that a known issuer key still cannot exceed the ceiling.
  // keccak256("pharos-voucher-sponsor/public-demo-issuer"). Never do this with a production sponsor.
  issuerKey: '0x11e441f3134ecadbb728425b1954eab686d489692e8bf92e998d9f3580b4bb3c',
  budgetWei: ethers.parseEther('0.001'),
  maxGasLimit: 100000n,
};

const provider = new ethers.JsonRpcProvider(ATLANTIC.rpcUrl, undefined, { staticNetwork: true });
const client = new SponsoredClient({ provider, sponsor: DEMO.sponsor });
const issuer = new ethers.Wallet(DEMO.issuerKey);
const app = new ethers.Interface(['function run(uint256)']);
const sponsorAbi = new ethers.Interface([
  'function epoch() view returns (uint32)',
  'function maxSerialsPerEpoch() view returns (uint32)',
  'function maxBudgetPerVoucherWei() view returns (uint96)',
  'function maxGasLimitPerTx() view returns (uint64)',
  'function epochExposureCapWei() view returns (uint256)',
  'function issuer() view returns (address)',
  'function paused() view returns (bool)',
]);
const sponsor = new ethers.Contract(DEMO.sponsor, sponsorAbi, provider);

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (a) => `${a.slice(0, 8)}…${a.slice(-6)}`;
const pros = (wei) => `${ethers.formatEther(wei)} PROS`;
const kv = (rows) => rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('');
const link = (path, text) => `<a href="${ATLANTIC.explorerUrl}/${path}" target="_blank" rel="noreferrer">${esc(text)} ↗</a>`;
const json = (o) => JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);

function status(text) {
  $('#status').innerHTML = `<i class="dot"></i> ${esc(text)}`;
}

// Storage is a convenience only: the demo works without it.
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

let wallet = store.get('pvs.wallet') ? new ethers.Wallet(store.get('pvs.wallet'), provider) : null;
let voucher = null;
let payerData = null;

function render(state, html) {
  $('#outState').textContent = state;
  const out = $('#out');
  out.className = 'terminal' + (state === 'WORKING' ? ' waiting' : '');
  out.innerHTML = html;
}

function working(cmd, line) {
  render('WORKING', `<p class="terminal-command">C:\\PHAROS&gt; ${esc(cmd)}</p><h3>${esc(line)}<span class="cursor">_</span></h3><div class="pixel-progress">${'<span></span>'.repeat(8)}</div>`);
}

function verdictBlock({ cmd, ok, title, code, body, rows = [], evidence }) {
  render(ok ? 'APPROVED' : 'BLOCKED', `
    <p class="terminal-command">C:\\PHAROS&gt; ${esc(cmd)}</p>
    <span class="verdict ${ok ? 'ok' : 'no'}">${ok ? '✓' : '×'} ${esc(title)}</span><br>
    ${code ? `<span class="code-tag">contract says: ${esc(code)}</span>` : ''}
    <p>${body}</p>
    ${rows.length ? `<p class="terminal-note">${rows.map(([k, v]) => `${esc(k)}: <b>${esc(v)}</b>`).join('<br>')}</p>` : ''}
    ${evidence ? `<pre>${esc(json(evidence))}</pre>` : ''}`);
}

async function refreshWallet() {
  if (!wallet) {
    $('#wallet').innerHTML = kv([['Address', 'None yet'], ['Balance', '—']]);
    return;
  }
  const [bal, nonce] = await Promise.all([provider.getBalance(wallet.address), provider.getTransactionCount(wallet.address)]);
  const activated = bal > 0n || nonce > 0;
  $('#wallet').innerHTML = kv([
    ['Address', link(`address/${wallet.address}`, short(wallet.address))],
    ['Balance', esc(pros(bal))],
    ['Activated', activated ? 'YES' : 'Not yet (Pharos needs any tiny deposit once)'],
  ]);
}

function newWallet() {
  const w = ethers.Wallet.createRandom();
  store.set('pvs.wallet', w.privateKey);
  wallet = w.connect(provider);
  voucher = null;
  payerData = null;
  $('#voucher').innerHTML = kv([['Status', 'No voucher yet']]);
  refreshWallet();
  status('NEW WALLET');
}

async function sign(sender, overrides = {}, signer = issuer) {
  const epoch = Number(await sponsor.epoch());
  const v = normalizeVoucher({
    sender,
    target: DEMO.target,
    selector: app.getFunction('run').selector,
    maxGasLimit: DEMO.maxGasLimit,
    budgetWei: DEMO.budgetWei,
    epoch,
    serial: Number(BigInt(ethers.keccak256(ethers.solidityPacked(['address', 'uint32'], [sender, epoch]))) % 100n),
    ...overrides,
  });
  return { voucher: v, payerData: signVoucher(signer, ATLANTIC.chainId, DEMO.sponsor, v) };
}

async function requestVoucher() {
  if (!wallet) newWallet();
  working('issue_voucher', 'SIGNING VOUCHER');
  ({ voucher, payerData } = await sign(wallet.address));
  $('#voucher').innerHTML = kv([
    ['Sender', esc(short(voucher.sender))],
    ['Pays for', `run(n) on ${link(`address/${voucher.target}`, short(voucher.target))}`],
    ['Budget', esc(pros(voucher.budgetWei))],
    ['Gas-limit cap', esc(voucher.maxGasLimit.toString())],
    ['Epoch · serial', `${voucher.epoch} · ${voucher.serial}`],
  ]);
  verdictBlock({
    cmd: 'issue_voucher',
    ok: true,
    title: 'You got a voucher',
    body: 'Signed instantly, no transaction and no gas needed. It only works for this wallet, this contract and this function, with a small budget, and it expires when the app starts a new period.',
    evidence: { voucher, payerDataBytes: ethers.getBytes(payerData).length, payerData },
  });
  status('VOUCHER READY');
}

async function preview(sender, pd, n = 1) {
  const tx = {
    sender,
    nonce: await provider.getTransactionCount(sender, 'pending'),
    to: DEMO.target,
    data: app.encodeFunctionData('run', [n]),
    gasLimit: 60000n,
    maxFeePerGas: ethers.parseUnits('2', 'gwei'),
    payerData: pd,
  };
  const block = await provider.getBlockNumber();
  const d = await client.previewDecision(tx, block);
  return { d, block, tx };
}

function needVoucher() {
  if (payerData) return false;
  verdictBlock({ cmd: 'check', ok: false, title: 'Get a voucher first', body: 'Press GET A VOUCHER in step 2.' });
  return true;
}

const TRIES = {
  async steal() {
    const thief = ethers.Wallet.createRandom();
    const { d, block, tx } = await preview(thief.address, payerData);
    return {
      cmd: 'willPay --as another_wallet',
      ok: d.approved,
      title: d.approved ? 'Approved' : 'Blocked · stolen voucher',
      code: d.decisionName,
      body: `Another wallet (${esc(short(thief.address))}) tried to use your exact voucher. The voucher has your wallet's address written inside it, so the sponsor says no. Your voucher and budget are untouched.`,
      rows: [['Read at block', block]],
      evidence: { checkPayment: { from: tx.sender, payerDataOf: wallet.address }, decision: d.decisionName },
    };
  },
  async forge() {
    const forger = ethers.Wallet.createRandom();
    const { payerData: forged } = await sign(wallet.address, {}, forger);
    const { d, block } = await preview(wallet.address, forged);
    return {
      cmd: 'willPay --voucher forged',
      ok: d.approved,
      title: d.approved ? 'Approved' : 'Blocked · fake signature',
      code: d.decisionName,
      body: 'Someone made the same voucher but signed it with their own key instead of the app\'s key. The sponsor only trusts the app\'s signature, so fake or edited vouchers never work.',
      rows: [['Signer', short(forger.address)], ['Read at block', block]],
      evidence: { signer: forger.address, sponsorIssuer: issuer.address, decision: d.decisionName },
    };
  },
  async inflate() {
    const { payerData: big } = await sign(wallet.address, { budgetWei: ethers.parseEther('1'), serial: (voucher.serial + 1) % 100 });
    const { d, block } = await preview(wallet.address, big);
    return {
      cmd: 'willPay --budget 1PROS --signed-by real_issuer',
      ok: d.approved,
      title: d.approved ? 'Approved' : 'Blocked · above the limit',
      code: d.decisionName,
      body: 'This voucher asks for 1 PROS and has a <b>real</b> app signature, as if a hacker stole the app\'s key. The contract still says no: the maximum per voucher is written into the contract, so even a stolen key cannot empty the gas fund.',
      rows: [['Read at block', block]],
      evidence: { requestedBudgetWei: ethers.parseEther('1'), decision: d.decisionName },
    };
  },
  async waste() {
    const { d, block } = await preview(wallet.address, payerData, 0);
    const sim = await client.simulateTarget({ sender: wallet.address, to: DEMO.target, data: app.encodeFunctionData('run', [0]) });
    return {
      cmd: 'send run(0)',
      ok: false,
      title: 'Not sent · this call would fail',
      code: `${d.decisionName}, but run(0) reverts`,
      body: 'The sponsor would accept this voucher, but the call itself (run with 0) fails. On Pharos a failed call still uses up the sponsor\'s budget, so the SDK tests it first and simply does not send it. Nobody pays anything.',
      rows: [['Sponsor decision', d.decisionName], ['Simulation', sim.ok ? 'ok' : 'reverts'], ['Read at block', block]],
      evidence: { sponsorDecision: d.decisionName, simulation: sim.ok ? 'ok' : (sim.message ?? 'reverted') },
    };
  },
};

async function tryIt(kind) {
  if (needVoucher()) return;
  working(kind, 'ASKING THE SPONSOR');
  try {
    verdictBlock(await TRIES[kind]());
    status('CHECK DONE');
  } catch (e) {
    verdictBlock({ cmd: kind, ok: false, title: 'RPC ERROR', body: esc(e.shortMessage ?? e.message) });
  }
}

async function send() {
  if (needVoucher()) return;
  working('send_gasless run(1)', 'RUNNING PREFLIGHT');
  try {
    const { d, block } = await preview(wallet.address, payerData, 1);
    const plan = await client.prepare({ sender: wallet.address, to: DEMO.target, data: app.encodeFunctionData('run', [1]), payerData });
    const policyLine = `Sponsor policy at block ${block}: ${d.decisionName}`;

    if (!plan.ok) {
      const why = {
        NOT_ACTIVATED: `The sponsor said <b>yes</b> to this exact transaction. One more Pharos rule: a brand-new address must receive any tiny amount once ("activate once, run gasless after"). Send a little PROS to ${esc(short(wallet.address))}, then press send again. The gas still comes from the sponsor.`,
        SPONSOR_UNFUNDED: 'The sponsor said <b>yes</b> to this exact transaction. Its gas fund on Pharos is not topped up yet, so the network would turn it away. As soon as it is funded, this button sends it for real.',
      }[plan.stage] ?? esc(plan.hint ?? plan.reason);
      const approvedYet = d.approved;
      verdictBlock({ cmd: 'send_gasless run(1)', ok: approvedYet, title: approvedYet ? 'Sponsor says yes · not sent yet' : 'Not sent', code: `${d.decisionName} · ${plan.stage}`, body: why, rows: [['Read at block', block]], evidence: { stage: plan.stage, reason: plan.reason, policyLine } });
      status('NOT SENT');
      return;
    }

    working('send_gasless run(1)', 'BROADCASTING 0x53');
    const before = await provider.getBalance(wallet.address);
    const r = await client.send(wallet, { to: DEMO.target, data: app.encodeFunctionData('run', [1]), payerData });
    const after = await provider.getBalance(wallet.address, r.blockNumber ?? 'latest');
    verdictBlock({
      cmd: 'send_gasless run(1)',
      ok: r.stage === 'SPONSORED_SUCCESS',
      title: r.stage === 'SPONSORED_SUCCESS' ? 'Sent · the sponsor paid the gas' : 'Not completed',
      code: r.stage,
      body: r.hash ? `Transaction ${link(`tx/${r.hash}`, short(r.hash))} in block ${esc(r.blockNumber)}. Your balance: ${esc(pros(before))} → ${esc(pros(after))}. The sponsor paid the gas.` : esc(r.hint ?? r.reason ?? ''),
      rows: [['Gas used', r.gasUsed ?? '—'], ['Sender paid', pros(before - after)]],
      evidence: { hash: r.hash, stage: r.stage, status: r.status },
    });
    refreshWallet();
    status('SENT');
  } catch (e) {
    verdictBlock({ cmd: 'send_gasless', ok: false, title: 'ERROR', body: esc(e.shortMessage ?? e.message) });
  }
}

async function loadConfig() {
  try {
    const [epoch, serials, cap, gas, ceiling, iss, paused, vault] = await Promise.all([
      sponsor.epoch(), sponsor.maxSerialsPerEpoch(), sponsor.maxBudgetPerVoucherWei(), sponsor.maxGasLimitPerTx(),
      sponsor.epochExposureCapWei(), sponsor.issuer(), sponsor.paused(), client.vaultHealth(),
    ]);
    $('#ceiling').textContent = pros(ceiling);
    $('#config').innerHTML = kv([
      ['Current period', esc(epoch)],
      ['Seats per period', esc(serials)],
      ['Max per voucher', esc(pros(cap))],
      ['Gas-limit cap', esc(gas)],
      ['App signing key (public here)', link(`address/${iss}`, short(iss))],
      ['Gas fund locked', esc(pros(vault.lockedWei))],
      ['State', paused ? 'PAUSED' : 'ACTIVE'],
    ]);
  } catch (e) {
    $('#config').innerHTML = kv([['RPC', esc(e.shortMessage ?? e.message)]]);
  }
}

document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(b.dataset.copy);
    b.textContent = 'COPIED';
  } catch {
    b.textContent = 'SELECT';
  }
  setTimeout(() => (b.textContent = 'COPY'), 1500);
}));

$('#newWallet').addEventListener('click', newWallet);
$('#getVoucher').addEventListener('click', () => requestVoucher().catch((e) => verdictBlock({ cmd: 'issue_voucher', ok: false, title: 'ERROR', body: esc(e.message) })));
$('#send').addEventListener('click', send);
document.querySelectorAll('[data-try]').forEach((b) => b.addEventListener('click', () => tryIt(b.dataset.try)));

if (!wallet) newWallet();
else refreshWallet();
loadConfig();
