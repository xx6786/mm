// gen-new1.mjs —— 2026-12-19 用户下令新建1个钱包领水推理。独立表 wallets-new1/1.xlsx，不碰现有表。绝不打印助记词/种子。
import ExcelJS from 'exceljs';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady, mnemonicGenerate, mnemonicToMiniSecret } from '@polkadot/util-crypto';
import { u8aToHex } from '@polkadot/util';
import fs from 'node:fs';
await cryptoWaitReady();
const DIR='wallets-new1', OUT=DIR+'/1.xlsx';
if (fs.existsSync(OUT)) { console.error('目标已存在，拒绝覆盖'); process.exit(1); }
const existing=new Set();
for (const f of ['wallets/2.xlsx','wallets-new50/50.xlsx']) {
  const wb=new ExcelJS.Workbook(); await wb.xlsx.readFile(f); const ws=wb.worksheets[0];
  for (let r=2;r<=ws.rowCount;r++){ const a=String(ws.getRow(r).getCell(2).value||'').trim(); if(a) existing.add(a); }
}
console.log('现有地址数:',existing.size);
const keyring=new Keyring({type:'sr25519',ss58Format:42});
let mnemonic,seed,pair;
do{ mnemonic=mnemonicGenerate(12); seed=mnemonicToMiniSecret(mnemonic); pair=keyring.addFromSeed(seed);}while(existing.has(pair.address));
const now=new Date().toISOString().slice(0,19).replace('T',' ');
const wb=new ExcelJS.Workbook(); const ws=wb.addWorksheet('wallets');
ws.addRow(['序号','地址(SS58)','助记词','私钥(种子 hex)','公钥 hex','SS58 前缀','生成时间(UTC)','领水结果','交易哈希','链上余额(FLOP)','凭证(FLOP)','状态','领水时间','推理时间','推理增量']);
ws.addRow([1,pair.address,mnemonic,u8aToHex(seed),u8aToHex(pair.publicKey),42,now,'','','','','待领水','','','']);
fs.mkdirSync(DIR,{recursive:true,mode:0o700});
await wb.xlsx.writeFile(OUT); fs.chmodSync(OUT,0o600);
fs.copyFileSync(OUT,DIR+'/1.xlsx.orig'); fs.chmodSync(DIR+'/1.xlsx.orig',0o600);
// 回读校验
const chk=new ExcelJS.Workbook(); await chk.xlsx.readFile(OUT); const row=chk.worksheets[0].getRow(2);
const addr=String(row.getCell(2).value).trim(), seedHex=String(row.getCell(4).value).trim();
const p=keyring.addFromSeed(Buffer.from(seedHex.replace(/^0x/,''),'hex'));
if(p.address!==addr){console.error('种子地址不一致');process.exit(1);}
if(existing.has(addr)){console.error('与现有重叠');process.exit(1);}
console.log('新建钱包校验通过 地址:',addr,'文件:',OUT,'备份:',DIR+'/1.xlsx.orig');
