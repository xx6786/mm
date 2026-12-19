// gen-new50.mjs —— 2026-12-19 用户下令：muse云电脑新建 50 个钱包领水，单独成表，不碰现有 wallets/2.xlsx。
// 生成后回读校验：50 个地址唯一、种子推导地址一致、与现有 500 个地址零重叠。绝不打印助记词/种子。
import ExcelJS from 'exceljs';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, mnemonicGenerate, mnemonicToMiniSecret } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import fs from 'node:fs';

await cryptoWaitReady();
const OUT = 'wallets/new50-20261219.xlsx';
if (fs.existsSync(OUT)) { console.error('目标文件已存在，拒绝覆盖:', OUT); process.exit(1); }

// 现有地址集合（只读地址列，查重叠）
const oldWb = new ExcelJS.Workbook();
await oldWb.xlsx.readFile('wallets/2.xlsx');
const oldWs = oldWb.worksheets[0];
const oldAddrs = new Set();
for (let r = 2; r <= oldWs.rowCount; r++) {
  const a = String(oldWs.getRow(r).getCell(2).value || '').trim();
  if (a) oldAddrs.add(a);
}
console.log('现有钱包地址数:', oldAddrs.size);

const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
const wb = new ExcelJS.Workbook();
const ws = wb.addWorksheet('wallets');
ws.addRow(['序号', '地址(SS58)', '助记词', '私钥(种子 hex)', '公钥 hex', 'SS58 前缀', '生成时间(UTC)', '领水结果', '交易哈希', '链上余额(FLOP)', '凭证(FLOP)', '状态', '领水时间', '推理时间', '推理增量']);
const seen = new Set();
for (let i = 1; i <= 50; i++) {
  let mnemonic, seed, pair;
  do {
    mnemonic = mnemonicGenerate(12);
    seed = mnemonicToMiniSecret(mnemonic);
    pair = keyring.addFromSeed(seed);
  } while (seen.has(pair.address) || oldAddrs.has(pair.address));
  seen.add(pair.address);
  ws.addRow([i, pair.address, mnemonic, u8aToHex(seed), u8aToHex(pair.publicKey), 42, now, '', '', '', '', '待领水', '', '', '']);
}
await wb.xlsx.writeFile(OUT);
fs.chmodSync(OUT, 0o600);

// 回读校验
const chk = new ExcelJS.Workbook();
await chk.xlsx.readFile(OUT);
const cws = chk.worksheets[0];
let ok = 0;
const chkSeen = new Set();
for (let r = 2; r <= cws.rowCount; r++) {
  const row = cws.getRow(r);
  const addr = String(row.getCell(2).value || '').trim();
  const seedHex = String(row.getCell(4).value || '').trim();
  const p = keyring.addFromSeed(Buffer.from(seedHex.replace(/^0x/, ''), 'hex'));
  if (p.address !== addr) { console.error('行', r, '种子与地址不一致'); process.exit(1); }
  if (chkSeen.has(addr) || oldAddrs.has(addr)) { console.error('行', r, '地址重复'); process.exit(1); }
  chkSeen.add(addr);
  ok++;
}
console.log('新钱包生成并回读校验通过:', ok, '个，文件:', OUT);
