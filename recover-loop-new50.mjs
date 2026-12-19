// recover-loop-new50.mjs —— 通用补结算 worker（2026-12-19 新50正式循环配套，替代 recover-orderN 一次性脚本）
// 用法: node recover-loop-new50.mjs --addr <地址> --miner <矿工> --endpoint <url> --escrow <FLOP>
//        --journal-dir <备份journal目录名> --channel <channelId> [--model qwen/qwen3-14b] [--interval-sec 600]
// 行为: 每 interval 查一次通道；未到期则 recover+close 重试合作结算；到期未签则提交 timeout 退款；
//       通道 closed/gone 即退出。最长跑 24 小时。RPC 从 FLOP_RPC_URL 或 ~/.flop/getblock.env 读，token 不落日志。
import { readFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const DIR = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const argOf = (k, d = '') => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const Addr = argOf('--addr'), Miner = argOf('--miner'), Endpoint = argOf('--endpoint');
const Model = argOf('--model', 'qwen/qwen3-14b');
const EscrowFlop = Number(argOf('--escrow', '1.6'));
const JournalName = argOf('--journal-dir');
const Channel = argOf('--channel');
const IntervalSec = Math.max(60, Number(argOf('--interval-sec', '600')) || 600);
if (!Addr || !Miner || !Endpoint || !JournalName || !Channel) { console.error('参数不全: --addr --miner --endpoint --journal-dir --channel 必填'); process.exit(1); }
const logFile = join(DIR, 'logs', `recover-${Channel.slice(2, 10)}.log`);
const say = (s) => { const line = `[${new Date().toISOString()}] ${s}`; try { appendFileSync(logFile, line + '\n'); } catch {} console.log(line); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const sdk = await import('@flop-labs/sdk');
const cc = sdk.computeChannel;
const profile = sdk.getFlopNetworkProfile('testnet');
const { Keyring } = require('@polkadot/keyring');
const { cryptoWaitReady } = require('@polkadot/util-crypto');
await cryptoWaitReady();
const pair = new Keyring({ type: 'sr25519', ss58Format: 42 })
  .addFromJson(JSON.parse(readFileSync(join(process.env.HOME, '.flop/session-wallets', Addr + '.json'), 'utf8')));
pair.decodePkcs8();
if (pair.address !== Addr) { say('session wallet 地址不匹配，退出'); process.exit(1); }
let rpcUrl = process.env.FLOP_RPC_URL;
if (!rpcUrl) { try { rpcUrl = readFileSync(join(process.env.HOME, '.flop/getblock.env'), 'utf8').match(/FLOP_RPC_URL=(\S+)/)[1]; } catch {} }
rpcUrl = rpcUrl || profile.rpc;
const client = await sdk.FlopClient.createWithKeypair(rpcUrl, pair, { expectedGenesisHash: profile.expectedGenesisHash });
const api = client.api;
const deadline = Date.now() + 24 * 3600 * 1000;
try {
  for (let attempt = 1; Date.now() < deadline; attempt++) {
    const ch = await api.query.computeChannel.channels(Channel);
    if (ch.isNone) { say('通道已不存在（gone），补结算结束'); break; }
    const j = ch.unwrap().toJSON();
    const state = Object.keys(j.state)[0];
    const head = (await api.rpc.chain.getHeader()).number.toNumber();
    const endBlock = Number(j.openedAt) + Number(j.sla.maxDuration);
    say(`第${attempt}次: 状态=${state} head=${head} endBlock=${endBlock}`);
    if (state === 'closed') { say('通道已关闭（合作结算或已退款），补结算结束'); break; }
    if (state === 'open' && head > endBlock) {
      // 到期未签：timeout 退款
      say('已到期，提交 timeout 退款');
      const nonce = await api.rpc.system.accountNextIndex(pair.address);
      const res = await new Promise((resolve) => {
        const t = setTimeout(() => resolve({ ok: false, reason: 'timeout 150s' }), 150000);
        api.tx.computeChannel.timeout(Channel).signAndSend(pair, { nonce, era: 0 }, (r) => {
          if (r.dispatchError) {
            let why = r.dispatchError.toString();
            if (r.dispatchError.isModule) { try { const m = api.registry.findMetaError(r.dispatchError.asModule); why = `${m.section}.${m.method}`; } catch {} }
            clearTimeout(t); resolve({ ok: false, reason: why });
          } else if (r.status.isInBlock || r.status.isFinalized) { clearTimeout(t); resolve({ ok: true }); }
        }).catch(e => { clearTimeout(t); resolve({ ok: false, reason: e.message }); });
      });
      say(`timeout 退款结果: ${JSON.stringify(res)}`);
      if (res.ok) break;
    } else if (state === 'open') {
      // 未到期：recover + close 重试合作结算
      try {
        const catalog = await cc.fetchCatalog(profile.gateway, fetch);
        const entry = catalog.find(c => c.id === Model);
        const model = cc.directModelFromCatalog(entry, Miner);
        const fh = await api.rpc.chain.getFinalizedHead();
        const at = await api.at(fh);
        const rawRoot = await at.query.modelRegistry.measuredRoots(model.identity.modelHash, 'Bf16');
        const identity = { ...model.identity, measuredRoot: rawRoot.unwrap().toU8a(true) };
        const journalDir = join(DIR, 'logs', JournalName);
        mkdirSync(journalDir, { recursive: true, mode: 0o700 });
        const journal = new cc.FileSpendJournal(journalDir, api.genesisHash.toHex().toLowerCase(), pair.address);
        const escrow = BigInt(Math.round(EscrowFlop * 1e6)) * 10n ** 12n;
        const session = await cc.LongSession.open({
          api, submitter: new cc.FlopChainSubmitter(api, client.signer, true),
          journal, miner: Miner, endpoint: Endpoint, modelIdentity: identity,
          windowSeconds: 3600, minOfferWindowSeconds: 1200, maxLockSeconds: 7200,
          maxChannelPlanck: escrow, minChannelPlanck: escrow, topUpPlanck: 'required',
          budgetPlanck: escrow, maxTurns: 1024,
          worstCaseTurnGn: (env) => cc.worstCaseTurnGn(model.price, model.contextLength, env),
          turnTimeoutSeconds: 300, walletEvidence: true, maxFeeMultiplierRaw: 0n,
        });
        const rec = await session.recover();
        say(`recover: ${JSON.stringify(rec, (k, v) => typeof v === 'bigint' ? v.toString() : v).slice(0, 500)}`);
        const report = await session.close();
        const orphaned = report.channels.filter(c => c.state === 'orphaned').length;
        say(`close: debited=${Number(report.debited) / 1e18} orphaned=${orphaned}`);
        if (!orphaned) { say('合作结算成功，补结算结束'); break; }
      } catch (e) { say(`补结算尝试失败: ${String(e?.message ?? e).slice(0, 300)}`); }
    }
    await sleep(IntervalSec * 1000);
  }
} finally { try { await client.disconnect(); } catch {} }
