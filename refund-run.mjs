// 自动退款：对已到期的通道提交 computeChannel.timeout，把押金退回钱包
// 用法: node refund-run.mjs <channelId> <agentAddress>
//
// 链上规定：timeout 只在「开通道块高 + maxDuration（20 分钟）」之后才受理，到期前提交会被拒绝。
// 所以这里先读通道状态，没到期就直接返回 notExpired，由守候器等到期后再来。
// 最后一行输出一个 JSON：{ ok, reason?, remaining? }
import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ApiPromise, WsProvider, Keyring } from '@polkadot/api';
import { cryptoWaitReady } from '@polkadot/util-crypto';

const CH = process.argv[2];
const WADDR = process.argv[3];
const out = (o) => { console.log(JSON.stringify(o)); process.exit(0); };
if (!CH || !WADDR) out({ ok: false, reason: 'usage: node refund-run.mjs <channelId> <agentAddress>' });

const wfile = join(homedir(), '.flop', 'session-wallets', `${WADDR}.json`);
if (!fs.existsSync(wfile)) out({ ok: false, reason: `no session wallet file ${wfile}` });
const data = JSON.parse(fs.readFileSync(wfile, 'utf8'));

await cryptoWaitReady();
const provider = new WsProvider(process.env.FLOP_RPC_URL || 'wss://testnet.flop.network/', 100, 3, 60000);
const api = await ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: false });

const done = (o) => { try { api.disconnect(); } catch { } out(o); };

const ch = await api.query.computeChannel.channels(CH);
if (ch.isNone) done({ ok: true, reason: 'gone' });
const j = ch.unwrap().toJSON();
const st = Object.keys(j.state)[0];
if (st === 'closed') done({ ok: true, reason: 'closed' });

const head = (await api.rpc.chain.getHeader()).number.toNumber();
const expiresAt = Number(j.openedAt) + Number(j.sla.maxDuration);
if (st !== 'open') done({ ok: false, reason: `state=${st}` });
if (head <= expiresAt) done({ ok: false, reason: 'notExpired', remaining: expiresAt - head + 1 });

// ---- expired: submit timeout ----
const kr = new Keyring({ type: 'sr25519', ss58Format: 42 });
const pair = kr.addFromJson(data);
pair.decodePkcs8();
if (pair.address !== WADDR) done({ ok: false, reason: `wallet mismatch ${pair.address}` });

const nonce = await api.rpc.system.accountNextIndex(pair.address);
const res = await new Promise((resolve) => {
  let unsub = null;
  const finish = (v) => { clearTimeout(t); try { unsub && unsub(); } catch { } resolve(v); };
  const t = setTimeout(() => finish({ ok: false, reason: 'timeout 150s' }), 150000);
  api.tx.computeChannel.timeout(CH)
    .signAndSend(pair, { nonce, era: 0 }, (r) => {
      if (r.dispatchError) {
        const d = r.dispatchError;
        let why = d.toString();
        if (d.isModule) {
          try { const m = api.registry.findMetaError(d.asModule); why = `${m.section}.${m.method}: ${m.docs.join(' ')}`; } catch { }
        } else if (d.isBadOrigin) why = 'BadOrigin';
        finish({ ok: false, reason: `dispatchError ${why}` });
      } else if (r.status.isInBlock || r.status.isFinalized) {
        finish({ ok: true, block: r.status.isInBlock ? r.status.asInBlock.toHex() : r.status.type });
      }
    })
    .then((u) => { unsub = u; })
    .catch((e) => finish({ ok: false, reason: e.message }));
});
done(res);
