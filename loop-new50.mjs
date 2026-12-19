// loop-new50.mjs —— 新50钱包正式循环入口（2026-12-19 测试成功后整理；muse云电脑专用）
// 一循环 = 选矿工(四验,失败换下一个) → 裸开多轮推理(mt-new50.mjs) → 合作结算
//          → 自动领补水(cliproxy链式代理) → 记汇总表。orphaned 时备份 journal 并拉起
//          recover-loop-new50.mjs 后台补结算(到期前重试,到期 timeout 退款)。
// 用法: node loop-new50.mjs --row 3 [--escrow 1.6] [--turns 35] [--max-tokens 1200]
//        [--loops 1] [--model qwen/qwen3-14b] [--max-fail 3] [--no-claim] [--dry-run]
// 安全: 种子/token 只在进程内与 ~/.flop/getblock.env(chmod600)，不进日志/argv/汇总表；
//       单钱包锁防并发；余额不够停不转账；补水滚动24h自律上限100；连续失败停损。
// 领币规则(用户2026-12-19): 补充需上次领取后花费≥0.425，额度=花费×2最少10，
//       滚动24h每账号≤100，接近上限按剩余额度最低2，合格补充无冷却。
import ExcelJS from 'exceljs';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, cpSync, rmSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
const DIR = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { Keyring } = require('@polkadot/keyring');
const { cryptoWaitReady, xxhashAsU8a, blake2AsU8a, decodeAddress } = require('@polkadot/util-crypto');
const { u8aConcat, u8aToHex, hexToU8a } = require('@polkadot/util');

const args = process.argv.slice(2);
const argOf = (k, d = '') => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const Row = Number(argOf('--row', '3'));
let Escrow = Number(argOf('--escrow', '1.6'));
const Turns = Number(argOf('--turns', '35'));
const MaxTok = Number(argOf('--max-tokens', '1200'));
const Loops = Math.max(1, Number(argOf('--loops', '1')) || 1);
const Model = argOf('--model', 'qwen/qwen3-14b');
const MaxFail = Math.max(1, Number(argOf('--max-fail', '3')) || 3);
const DryRun = args.includes('--dry-run');
const NoClaim = args.includes('--no-claim');
const Table = argOf('--table', 'wallets-new50/50.xlsx');
const ClaimFirst = args.includes('--claim-first');
const ESCROW_CAP = 2.5; // 被拒升押金上限，防失控
const MODEL_HASH = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce'; // qwen3-14b
const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const FAUCET = 'https://faucet.flop.network';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).replaceAll('/', '-');
mkdirSync(join(DIR, 'logs'), { recursive: true });
const runLog = join(DIR, 'logs', `loop-new50-row${Row}-${Date.now()}.log`);
const say = (s) => { const line = `[${stamp()}] ${s}`; console.log(line); if (!DryRun) { try { appendFileSync(runLog, line + '\n'); } catch {} } };

// ---------- 钱包 ----------
await cryptoWaitReady();
const wb = new ExcelJS.Workbook();
await wb.xlsx.readFile(join(DIR, Table));
const row = wb.worksheets[0].getRow(Row);
const Addr = String(row.getCell(2).value).trim();
const seedHex = String(row.getCell(4).value).trim();
const pair = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromSeed(hexToU8a(seedHex));
if (pair.address !== Addr) { console.error('种子地址不一致'); process.exit(1); }
const kdir = join(homedir(), '.flop', 'session-wallets');
mkdirSync(kdir, { recursive: true, mode: 0o700 });
const kfile = join(kdir, Addr + '.json');
if (!existsSync(kfile)) writeFileSync(kfile, JSON.stringify(pair.toJson(), null, 2), { mode: 0o600 });

// ---------- 单钱包锁 ----------
const lockFile = join(DIR, 'logs', `loop-new50-${Addr.slice(0, 8)}.lock`);
if (!DryRun && existsSync(lockFile)) {
  const oldPid = Number(readFileSync(lockFile, 'utf8').trim());
  let alive = false; try { process.kill(oldPid, 0); alive = true; } catch {}
  if (alive) { console.error(`钱包已有循环在跑 pid=${oldPid}，退出`); process.exit(1); }
}
if (!DryRun) writeFileSync(lockFile, String(process.pid));
const unlock = () => { try { rmSync(lockFile); } catch {} };
process.on('exit', unlock);

// ---------- RPC / 链上读数 ----------
let rpcUrl = process.env.FLOP_RPC_URL;
if (!rpcUrl) { try { rpcUrl = readFileSync(join(homedir(), '.flop/getblock.env'), 'utf8').match(/FLOP_RPC_URL=(\S+)/)[1]; } catch {} }
const sdk = await import('@flop-labs/sdk');
const profile = sdk.getFlopNetworkProfile('testnet');
rpcUrl = rpcUrl || profile.rpc;
let rpcHost = rpcUrl; try { rpcHost = new URL(rpcUrl).host; } catch {}
const client = await sdk.FlopClient.createWithKeypair(rpcUrl, pair, { expectedGenesisHash: profile.expectedGenesisHash });
const api = client.api;
// 凭证存储键（verify-one.mjs 实测口径）
const INST = '0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee';
const INST_HASH = '0x8e66bd7769d86ee0f4a81afe3126cafd';
const K_VCH = u8aToHex(u8aConcat(xxhashAsU8a('Assets', 128), xxhashAsU8a('Account', 128), hexToU8a(INST_HASH), hexToU8a(INST), blake2AsU8a(decodeAddress(Addr), 128), decodeAddress(Addr)));
async function chainState() {
  const a = await api.query.system.account(Addr);
  let voucher = 0;
  try {
    const raw = await api.rpc.state.getStorage(K_VCH);
    if (raw) { const b = hexToU8a(raw.toHex()); let v = 0n; for (let i = 15; i >= 0; i--) v = (v << 8n) | BigInt(b[i]); voucher = Number(v) / 1e18; }
  } catch {}
  return { free: Number(a.data.free.toBigInt()) / 1e18, reserved: Number(a.data.reserved.toBigInt()) / 1e18, voucher };
}

// ---------- 选矿工 + 四验 ----------
async function candidates() {
  const cat = await sdk.computeChannel.fetchCatalog(profile.gateway, fetch);
  const e = cat.find(c => c.id === Model);
  const admitted = new Set((e?.['x-flop']?.price_sources ?? []).map(s => s.miner_address));
  const j = await (await fetch('https://hayesfloptribe.com/api/miners?all=1', { signal: AbortSignal.timeout(20000) })).json();
  return (j.data ?? j)
    .filter(r => r.model === Model && r.ready === true && Number(r.capacity_free_slots) > 0 && admitted.has(r.miner))
    .sort((a, b) => (Number(b.successRate6h) || 0) - (Number(a.successRate6h) || 0) || (Number(a.in_progress) || 999) - (Number(b.in_progress) || 999));
}
async function verifyMiner(c) {
  const fails = [];
  // 验1 catalog 准入（candidates 已过滤，这里现查确认未轮换掉）
  try {
    const cat = await sdk.computeChannel.fetchCatalog(profile.gateway, fetch);
    const e = cat.find(x => x.id === Model);
    const ok = (e?.['x-flop']?.price_sources ?? []).some(s => s.miner_address === c.miner);
    if (!ok) fails.push('catalog未准入');
  } catch (err) { fails.push('catalog查询失败'); }
  // 验2 签名报价仅参考（裸开模式，不作门槛，防 nonce 被抢）
  let quote = '无';
  try {
    const j = await (await fetch(`http://127.0.0.1:4000/api/session-offers?miner=${c.miner}&model=${MODEL_HASH}`, { signal: AbortSignal.timeout(10000) })).json();
    if (j.data?.length) quote = '有';
  } catch {}
  // 验3 info-proof ready
  try {
    const r = await fetch(`${c.endpoint}/session/info-proof`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challenge: randomBytes(32).toString('hex') }), signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    if (j.ready !== true) fails.push('info-proof未ready');
  } catch { fails.push('info-proof失败'); }
  // 验4 实时空位（tribe 现查，不用名单缓存）
  try {
    const j = await (await fetch('https://hayesfloptribe.com/api/miners?all=1', { signal: AbortSignal.timeout(20000) })).json();
    const r = (j.data ?? j).find(x => x.miner === c.miner);
    if (!(Number(r?.capacity_free_slots) > 0)) fails.push('无实时空位');
    else c.capacity_free_slots = Number(r.capacity_free_slots);
  } catch { fails.push('空位查询失败'); }
  say(`  四验 ${c.name}: ${fails.length ? '✗ ' + fails.join('、') : '✓ 全过'}（报价参考:${quote} 空位:${c.capacity_free_slots} succ6h:${c.successRate6h}）`);
  return fails;
}

// ---------- 跑一单（子进程 mt-new50，前台等完） ----------
function runOrder(c, escrow) {
  return new Promise((resolve) => {
    const logName = `loop-new50-order-row${Row}-${Date.now()}.log`;
    const logPath = join(DIR, 'logs', logName);
    // 清 live journal（上一单已备份/结算；journal 锁由本进程独占）
    const journalDir = join(DIR, 'logs', `mt-journal-${Addr.slice(0, 8)}`);
    try { rmSync(journalDir, { recursive: true, force: true }); } catch {}
    const outFd = openSync(join(DIR, 'logs', logName.replace('.log', '-stdout.log')), 'a');
    const child = spawn(process.execPath, [join(DIR, 'mt-new50.mjs'),
      '--miner', c.miner, '--endpoint', c.endpoint, '--model', Model, '--miner-name', c.name,
      '--max-flop', String(escrow), '--addr', Addr, '--kstore', kfile,
      '--turns', String(Turns), '--max-tokens-per-turn', String(MaxTok), '--log-file', logName],
      { cwd: DIR, stdio: ['ignore', outFd, outFd], env: { ...process.env, FLOP_MT_ENABLE: '1', FLOP_RPC_URL: rpcUrl } });
    say(`  已开单 pid=${child.pid} 矿工=${c.name} 押金=${escrow} 日志=${logPath}`);
    child.on('exit', (code) => {
      let log = ''; try { log = readFileSync(logPath, 'utf8'); } catch {}
      const channel = log.match(/"channel":\s*"(0x[0-9a-f]{64})"/)?.[1] ?? null;
      const turnsDone = (log.match(/轮完成/g) || []).length;
      const gn = log.match(/累计 G_n=(\d+)/g)?.pop()?.match(/(\d+)$/)?.[1] ?? '0';
      const finalJson = log.split('\n').filter(l => l.startsWith('{"cooperative"')).pop();
      let cooperative = false, debited = 0, orphaned = [];
      if (finalJson) { try { const j = JSON.parse(finalJson); cooperative = j.cooperative; debited = j.debited_flop; orphaned = j.orphaned ?? []; } catch {} }
      const failLine = log.split('\n').filter(l => l.includes('SESSION_FAILED')).pop() ?? '';
      const afterFail = log.match(/失败后合作结算完成：debited=([\d.]+) FLOP，orphaned=(\d+)/);
      if (afterFail && Number(afterFail[2]) === 0 && turnsDone > 0) { cooperative = true; debited = Number(afterFail[1]); }
      if (afterFail && Number(afterFail[2]) > 0 && channel) orphaned = [channel];
      resolve({ code, logPath, channel, turnsDone, gn: Number(gn), cooperative, debited, orphaned, failLine });
    });
  });
}
const isPreChannelFail = (r) => !r.channel && r.turnsDone === 0;

// ---------- 补水领取（cliproxy 链式代理：SeekProxy 外层 → CliProxy 内层，凭证只读文件不输出） ----------
function readAuth(file) {
  try { return readFileSync(join(DIR, file), 'utf8').split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith('#')); }
  catch { return []; }
}
function chainTunnel(host, port) {
  const cp = readAuth('cliproxy-auth.txt'); // 主机/端口/账号/密码/地区/粘性/协议
  const sp = readAuth('seekproxy-auth.txt'); // 账号/密码
  const CP_HOST = process.env.FLOP_CP_HOST || cp[0], CP_PORT = Number(process.env.FLOP_CP_PORT || cp[1]);
  const CP_USER = process.env.FLOP_CP_USER || cp[2], CP_PASS = process.env.FLOP_CP_PASS || cp[3];
  const CP_REGION = process.env.FLOP_CP_REGION || cp[4] || 'JP';
  const SP_HOST = process.env.FLOP_SP_HOST || 'proxy.seekproxy.com', SP_PORT = Number(process.env.FLOP_SP_PORT || 9999);
  const SP_USER = process.env.FLOP_SP_USER || sp[0], SP_PASS = process.env.FLOP_SP_PASS || sp[1];
  if (!CP_HOST || !CP_PORT || !CP_USER || !CP_PASS || !SP_USER || !SP_PASS) return Promise.reject(new Error('代理凭证文件不完整'));
  const sid = Date.now().toString(36) + randomBytes(4).toString('hex');
  const cpBase = CP_USER.includes('-region-') ? CP_USER.slice(0, CP_USER.indexOf('-region-')) : CP_USER;
  const cpUser = `${cpBase}-region-${CP_REGION}-sid-${sid}-t-15`;
  const spBase = SP_USER.includes('-sid-') ? SP_USER.slice(0, SP_USER.indexOf('-sid-')) : SP_USER;
  const spUser = `${spBase}-sid-${sid}`;
  return new Promise((resolve, reject) => {
    const s = net.connect(SP_PORT, SP_HOST);
    let buf = '', stage = 1, done = false;
    const fail = (e) => { if (!done) { done = true; try { s.destroy(); } catch {} reject(e); } };
    s.setTimeout(30000, () => fail(new Error('链式隧道超时')));
    s.once('error', fail);
    s.once('connect', () => {
      const auth = Buffer.from(spUser + ':' + SP_PASS).toString('base64');
      s.write(`CONNECT ${CP_HOST}:${CP_PORT} HTTP/1.1\r\nHost: ${CP_HOST}:${CP_PORT}\r\nProxy-Authorization: Basic ${auth}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    });
    s.on('data', (d) => {
      buf += d.toString('latin1');
      for (;;) {
        let end = buf.indexOf('\r\n\r\n'); if (end >= 0) end += 4;
        else { const j = buf.indexOf('\n\n'); if (j < 0) return; end = j + 2; }
        const statusLine = buf.slice(0, buf.indexOf('\n')).trim();
        buf = buf.slice(end);
        if (!/ 200 /.test(statusLine)) return fail(new Error(`代理拒绝 CONNECT stage${stage}: ${statusLine}`));
        if (stage === 1) {
          stage = 2;
          const auth = Buffer.from(cpUser + ':' + CP_PASS).toString('base64');
          s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Authorization: Basic ${auth}\r\nProxy-Connection: keep-alive\r\n\r\n`);
        } else {
          done = true;
          s.removeAllListeners('data'); s.removeAllListeners('timeout'); s.removeAllListeners('error');
          s.setTimeout(0);
          resolve(s); return;
        }
      }
    });
  });
}
async function faucetHttp(method, path, body, headers = {}) {
  const raw = await chainTunnel('faucet.flop.network', 443);
  const sock = await new Promise((resolve, reject) => {
    const t = tls.connect({ socket: raw, servername: 'faucet.flop.network', rejectUnauthorized: false }, () => resolve(t));
    t.once('error', reject); t.setTimeout(30000, () => { t.destroy(); reject(new Error('TLS超时')); });
  });
  return new Promise((resolve, reject) => {
    const chunks = [];
    sock.setTimeout(60000, () => { sock.destroy(); reject(new Error('faucet响应超时')); });
    sock.on('data', d => chunks.push(d));
    sock.once('error', reject);
    sock.once('close', () => {
      const buf = Buffer.concat(chunks);
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return reject(new Error('faucet响应无头'));
      const head = buf.slice(0, i).toString('latin1');
      const status = Number(head.split('\r\n')[0].split(' ')[1]) || 0;
      let bodyBuf = buf.slice(i + 4);
      if (/transfer-encoding:\s*chunked/i.test(head)) {
        const out = []; let b = bodyBuf;
        for (;;) {
          const ci = b.indexOf('\r\n'); if (ci < 0) break;
          const size = parseInt(b.slice(0, ci).toString('latin1'), 16);
          if (!Number.isFinite(size) || size === 0) break;
          out.push(b.slice(ci + 2, ci + 2 + size)); b = b.slice(ci + 2 + size + 2);
        }
        bodyBuf = Buffer.concat(out);
      }
      resolve({ status, text: bodyBuf.toString('utf8') });
    });
    const payload = body ? JSON.stringify(body) : '';
    sock.write(`${method} ${path} HTTP/1.1\r\nHost: faucet.flop.network\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n${payload}`);
  });
}
// 滚动24h补水自律计数
const claimLedger = join(DIR, 'logs', `loop-new50-claims-${Addr.slice(0, 8)}.json`);
function claimLedgerRead() { try { return JSON.parse(readFileSync(claimLedger, 'utf8')); } catch { return []; } }
function claimed24h() {
  const now = Date.now();
  return claimLedgerRead().filter(x => now - x.t < 24 * 3600 * 1000).reduce((n, x) => n + x.amount, 0);
}
async function claimRefill() {
  const used = claimed24h();
  if (used >= 100) { say(`  补水跳过: 滚动24h已领 ${used}/100`); return 0; }
  for (let attempt = 1; attempt <= 40; attempt++) {
    const nonce = Date.now().toString();
    const msg = ['flop-faucet-agent/v1', GENESIS, Addr, nonce].join('|');
    const signature = '0x' + Buffer.from(pair.sign(new TextEncoder().encode(msg))).toString('hex');
    let res;
    try { res = await faucetHttp('POST', '/v1/testnet/agent-claims', { address: Addr, nonce, signature, async: true }); }
    catch (e) { say(`  补水第${attempt}次网络失败: ${e.message}，30秒后重试`); await sleep(30000); continue; }
    let j = {}; try { j = JSON.parse(res.text); } catch {}
    if (res.status === 503 || res.status === 429 || j.reason === 'faucet_busy' || j.reason === 'daily_cap') {
      const wait = Math.min(120, Math.max(10, Number(j.retryAfterSeconds) || 30));
      say(`  补水第${attempt}次 ${j.reason || res.status}，${wait}秒后重试`);
      await sleep(wait * 1000); continue;
    }
    if (res.status === 202 || j.token || j.receipt) {
      const token = j.token || j.receipt;
      for (let p = 0; p < 30; p++) {
        await sleep(5000);
        try {
          const s = await faucetHttp('GET', `/v1/testnet/agent-claims/status?receipt=${encodeURIComponent(token)}`, null, { authorization: `Bearer ${token}` });
          const sj = JSON.parse(s.text);
          if (sj.status === 'finalized' || sj.amount) {
            const amount = Number(sj.amount) || 0;
            const ledger = claimLedgerRead(); ledger.push({ t: Date.now(), amount });
            writeFileSync(claimLedger, JSON.stringify(ledger));
            say(`  补水到账 ${amount} FLOP（24h累计 ${claimed24h()}/100）`);
            return amount;
          }
          if (sj.status && sj.status !== 'pending') { say(`  补水回执状态 ${sj.status}: ${s.text.slice(0, 200)}`); return 0; }
        } catch (e) { say(`  补水轮询失败: ${e.message}`); }
      }
      say('  补水轮询超时未确认'); return 0;
    }
    say(`  补水被拒 HTTP ${res.status}: ${res.text.slice(0, 300)}`);
    return 0;
  }
  say('  补水重试40次仍忙，放弃本轮'); return 0;
}

// ---------- 汇总表 ----------
const summaryCsv = join(DIR, 'logs', 'loop-new50-summary.csv');
function summaryRow(cols) {
  if (!existsSync(summaryCsv)) writeFileSync(summaryCsv, '﻿时间,行号,循环,矿工,押金,轮次,G_n,合作结算,凭证增量,补水,余额,通道,备注\n');
  appendFileSync(summaryCsv, cols.map(x => `"${String(x ?? '').replaceAll('"', '""')}"`).join(',') + '\n');
}

// ---------- 主循环 ----------
say(`新50循环启动 行${Row} ${Addr} 押金${Escrow} 轮次${Turns}×≤${MaxTok}token 循环${Loops}次 模型${Model} RPC host=${rpcHost}${DryRun ? ' [dry-run]' : ''}`);
const start = await chainState();
say(`起始余额 free=${start.free.toFixed(4)} reserved=${start.reserved.toFixed(4)} 凭证=${start.voucher.toFixed(4)} 24h已补水=${claimed24h()}/100`);
if (ClaimFirst && !DryRun) {
  say('首次领水（--claim-first）...');
  const got = await claimRefill();
  const now = await chainState();
  say(`首次领水到账=${got} 余额=${now.free.toFixed(4)}`);
  if (now.free < Escrow + 1.2) { say('领水后余额仍不够开单，停'); await client.disconnect(); unlock(); process.exit(1); }
}

if (DryRun) {
  const cands = await candidates();
  say(`[dry-run] 候选矿工 ${cands.length} 个，前5:`);
  cands.slice(0, 5).forEach(c => say(`  ${c.name} slots=${c.capacity_free_slots} inprog=${c.in_progress} succ6h=${c.successRate6h} settled6h=${c.settled6h} minEsc=${c.minEscrowFlop}`));
  let picked = null;
  for (const c of cands.slice(0, 5)) { if (!(await verifyMiner(c)).length) { picked = c; break; } }
  say(picked ? `[dry-run] 将选矿工 ${picked.name} 押金${Escrow} 开单（未真开）` : '[dry-run] 前5候选四验全不过');
  say(`[dry-run] 余额检查: free=${start.free.toFixed(4)} 需≥押金+gas余量=${(Escrow + 1.2).toFixed(2)} ${start.free >= Escrow + 1.2 ? '✓' : '✗ 不够会停'}`);
  await client.disconnect(); process.exit(picked ? 0 : 1);
}

let consecFail = 0;
for (let loop = 1; loop <= Loops; loop++) {
  if (consecFail >= MaxFail) { say(`连续失败${consecFail}次达停损线，停`); break; }
  const before = await chainState();
  say(`=== 循环 ${loop}/${Loops} 余额=${before.free.toFixed(4)} 凭证=${before.voucher.toFixed(4)} ===`);
  if (before.free < Escrow + 1.2) { say(`余额不够押金+gas余量(${Escrow}+1.2)，停（不擅自转账）`); break; }
  // 选矿工+开单：开单前失败换下一个；opening escrow 不够则升押金(上限2.5)重试
  const tried = new Set();
  let result = null, miner = null, escrowUsed = Escrow;
  for (let attempt = 1; attempt <= 8 && !result; attempt++) {
    const cands = (await candidates()).filter(c => !tried.has(c.miner));
    if (!cands.length) { say('无候选矿工，等60秒'); await sleep(60000); continue; }
    let c = null;
    for (const cand of cands.slice(0, 5)) {
      tried.add(cand.miner);
      if (!(await verifyMiner(cand)).length) { c = cand; break; }
    }
    if (!c) { say(`试${attempt}: 前5候选四验全不过，等60秒`); await sleep(60000); continue; }
    miner = c; escrowUsed = Escrow;
    const r = await runOrder(c, escrowUsed);
    if (isPreChannelFail(r)) {
      const need = r.failLine.match(/opening escrow[^\d]*([\d.]+)/i)?.[1] ?? r.failLine.match(/required[^\d]*([\d.]+)/i)?.[1];
      say(`  开单前失败（不扣押金）: ${r.failLine.slice(0, 200)}`);
      if (need && Number(need) > Escrow && Number(need) <= ESCROW_CAP) {
        Escrow = Math.ceil((Number(need) + 0.05) * 100) / 100;
        say(`  opening escrow 需 ${need}，押金升到 ${Escrow} 重试`);
      }
      continue;
    }
    result = r;
  }
  if (!result) { say('试8次未开成单，本循环失败'); consecFail++; continue; }
  say(`  结果: ${result.turnsDone}轮 G_n=${result.gn} 合作结算=${result.cooperative} debited=${result.debited} orphaned=${result.orphaned.length} 通道=${result.channel ?? '-'}`);
  let refill = 0;
  if (result.orphaned.length && result.channel) {
    // 备份 journal + 后台补结算
    const bakName = `mt-journal-${Addr.slice(0, 8)}-loop${Date.now()}`;
    try { cpSync(join(DIR, 'logs', `mt-journal-${Addr.slice(0, 8)}`), join(DIR, 'logs', bakName), { recursive: true }); } catch {}
    const recLog = openSync(join(DIR, 'logs', `recover-${result.channel.slice(2, 10)}-stdout.log`), 'a');
    const rec = spawn(process.execPath, [join(DIR, 'recover-loop-new50.mjs'),
      '--addr', Addr, '--miner', miner.miner, '--endpoint', miner.endpoint, '--model', Model,
      '--escrow', String(escrowUsed), '--journal-dir', bakName, '--channel', result.channel],
      { cwd: DIR, detached: true, stdio: ['ignore', recLog, recLog], env: { ...process.env, FLOP_RPC_URL: rpcUrl } });
    rec.unref();
    say(`  orphaned: journal备份=${bakName} 补结算worker pid=${rec.pid}（到期前每10分钟重试，到期退款）`);
  }
  if (result.cooperative && !NoClaim) refill = await claimRefill();
  const after = await chainState();
  const voucherDelta = after.voucher - before.voucher;
  summaryRow([stamp(), Row, loop, miner.name, escrowUsed, result.turnsDone, result.gn, result.cooperative ? '是' : '否', voucherDelta.toFixed(4), refill, after.free.toFixed(4), result.channel ?? '', result.cooperative ? '' : (result.failLine || 'orphaned补结算中').slice(0, 120)]);
  say(`  凭证增量=${voucherDelta.toFixed(4)} 补水=${refill} 余额=${after.free.toFixed(4)}`);
  if (result.cooperative) consecFail = 0; else consecFail++;
}
const end = await chainState();
say(`循环结束 余额=${end.free.toFixed(4)}（起始${start.free.toFixed(4)}）凭证=${end.voucher.toFixed(4)}（起始${start.voucher.toFixed(4)}）汇总表=${summaryCsv}`);
await client.disconnect();
unlock();
