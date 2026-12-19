// multi-turn-run.mjs —— 同一通道多轮对话跑单层（2026-12-17 新增；2026-12-18 用户定接入主推理，守候器默认拉起本脚本，config infer.multiTurn=false 回滚单轮）
// 策略依据：凭证 = min(押金, G_n×固定价)；多轮时每轮 envelope 带全部历史 messages，
// 矿工每轮重读全部上下文，G_n 近似平方级累积（社区实测 1 FLOP/15轮 → 0.2036 凭证，单轮仅 ~0.001）。
// 实现路径：SDK 高层 LongSession（@flop-labs/sdk computeChannel.LongSession，CLI direct lane 同款），
//   open() 只验证矿工/模型不买通道，turn() 按需买/充值/滚动通道，close() 合作结算。
//   组装方式照抄 CLI directLane 的 wallet 路径：catalog 取模型身份+价格 → 链上读 measuredRoot →
//   FlopChainSubmitter + FileSpendJournal → LongSession.open。
// 参数与 launch-run.mjs 对齐，另加 --turns / --max-tokens-per-turn / --dry-run。
// 日志兼容守候器：成功行含 "cooperative":true 与 "settle_tx":"0x…"；通道行 "channel":"0x<64hex>"；
//   失败行含 SESSION_FAILED。守候器 readOutcome/findChannel 可直接解析。
// Win/Linux 双版：核心 .mjs 两边共用，同步 flop2 时整文件拷贝（无平台专属代码）。
import { readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { makePrompt } from './prompt-gen.mjs';

const DIR = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const argOf = (k, d = '') => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const Miner = argOf('--miner');
const Endpoint = argOf('--endpoint');
const Model = argOf('--model', 'qwen/qwen3-14b');
const MinerName = argOf('--miner-name', 'm');
const KeepGas = Number(argOf('--keep-gas', '0.6'));
const MaxFlop = Number(argOf('--max-flop', '1'));            // 押金/预算上限（FLOP）
const Addr = argOf('--addr');
const KStore = argOf('--kstore');
const LogFile = argOf('--log-file');
const Turns = Math.max(1, Math.min(60, Number(argOf('--turns', '15')) || 15));
const MaxTokensPerTurn = Math.max(64, Math.min(4096, Number(argOf('--max-tokens-per-turn', '1200')) || 1200));
const DryRun = args.includes('--dry-run');
// Token 预算保护：累计上下文估算上限。历史实测单轮 4096 输出+长输入出现过 turn 超时/524/deadline；
// 多轮上下文滚到几万 token 时矿工处理失败概率上升，接近上限提前结算收尾，不硬撑满轮数。
// 模型选择（2026-12-18 用户废除上下文 >30000 规则）：qwen3-32b-fp8 纳入候选并排第一（G_n/token 最高约78），
// 其余按原顺序。catalog 实测：
// qwen3.8-27b 65536；qwen3-14b/8b/4b/1.7b 40960；qwen2.5-14b/7b/coder-7b 32768；
// qwen3-32b-fp8 上下文 16384。选矿工时按此顺序找有可靠矿工的模型。
export const MODEL_CANDIDATES = [
  'qwen/qwen3-32b-fp8',
  'qwen/qwen3.8-27b',
  'deepseek-ai/deepseek-v4.1-flash-1017',
  'qwen/qwen3-14b',
  'qwen/qwen3-8b',
  'qwen/qwen2.5-14b-instruct',
  'qwen/qwen3-4b',
  'qwen/qwen2.5-7b-instruct',
  'qwen/qwen2.5-coder-7b-instruct',
  'qwen/qwen3-30b-a3b-fp8',
  'qwen/qwen3-1.7b',
];
// 上下文上限：默认按所选模型 catalog 的 context_length × 0.88（留安全边际），
// FLOP_MT_CONTEXT_CAP 可覆盖；dry-run 无 catalog 时用 36000（14b 的 40960×0.88）。
let ContextCap = Number(process.env.FLOP_MT_CONTEXT_CAP || 36000);
const TurnTimeoutSec = Number(process.env.FLOP_MT_TURN_TIMEOUT || 300);

const pad = (n) => String(n).padStart(2, '0');
const d0 = new Date();
try { mkdirSync(join(DIR, 'logs'), { recursive: true }); } catch { }
const Log = join(DIR, 'logs', LogFile || `run-mt-${MinerName}_${pad(d0.getHours())}${pad(d0.getMinutes())}${pad(d0.getSeconds())}.log`);
const say = (s) => { if (!DryRun) { try { appendFileSync(Log, s + '\n'); } catch { } } console.log(s); };

// 粗估 token：中文约 1 字 1 token，英文约 4 字符 1 token（宁可高估，保护优先）
const estTokens = (s) => {
  let n = 0;
  for (const ch of String(s)) n += ch.codePointAt(0) > 0x2e7f ? 1 : 0.3;
  return Math.ceil(n);
};

// 追问池：每轮引用前文、要求长输出、带随机参数；组合随机抽取不重复
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const ri = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
const FOLLOWUPS = [
  () => `针对你上一轮报告里最薄弱的 ${ri(2, 4)} 个环节，逐条展开细化：每个环节补上数据依据、责任分工和完成时限，写成可直接执行的条目，不要重复前面的结论。`,
  () => `把你前面方案里涉及成本的部分单独抽出来，做一份预算表：分 ${ri(4, 7)} 个科目，列单价、数量、月度与年度金额，并说明每项的测算依据和可压缩空间。`,
  () => `站在反对者的角度，挑出前面结论里 ${ri(3, 5)} 个最可能被质疑的点，逐条反驳并给出修正后的表述，修正处要标注与原文的差异。`,
  () => `基于前面全部内容，写一份给${pick(['管理层', '主管部门', '合作方', '一线班组'])}的汇报版本：保留关键数字，结构重组，篇幅约 ${pick([1200, 1500, 1800])} 字。`,
  () => `把前面提到的改进措施排成未来 ${ri(3, 6)} 个月的执行排期：按周拆解，标注里程碑、依赖关系和风险点，并给出延期时的备选方案。`,
  () => `针对前面材料中互相矛盾或数据缺失的地方，列出 ${ri(4, 8)} 个需要进一步核实的问题，每个问题说明核实方法、需要找谁、预计耗时。`,
  () => `假设预算被砍掉 ${pick([20, 30, 40])}%，基于前面的方案重新排序优先级：哪些保留、哪些推迟、哪些取消，逐项说明理由和影响。`,
  () => `把前面方案的核心流程写成一份操作手册：分步骤说明每一步的输入、操作、输出和验收标准，新人照着就能做。`,
  () => `结合前面讨论，分析这个项目未来 ${ri(1, 3)} 年可能出现的 ${ri(3, 5)} 种变化情景，每种情景下方案要怎么调整，提前准备什么。`,
  () => `给前面报告补一章案例分析：虚构但合理的 ${ri(2, 3)} 个典型个案，写清背景、处理过程、结果和可复用的经验。`,
  () => `把前面的结论改写成问答形式，模拟${pick(['评审会', '答辩', '媒体采访'])}上会被问到的 ${ri(6, 10)} 个尖锐问题，逐个给出有数据支撑的回答。`,
  () => `对前面方案做一次风险评估：列风险清单（概率、影响、应对、责任人），并挑出最高风险的 ${ri(2, 3)} 项写详细预案。`,
];
function buildTurnPrompts(turns) {
  const prompts = [makePrompt() + '\n\n请完整写出报告全文，不要只列提纲，不要提问。'];
  const pool = [...FOLLOWUPS];
  for (let i = 1; i < turns; i++) {
    if (!pool.length) pool.push(...FOLLOWUPS);
    const idx = Math.floor(Math.random() * pool.length);
    prompts.push(pool.splice(idx, 1)[0]() + '\n\n请基于我们前面全部对话内容作答，写完整、写详细，不要只列提纲。');
  }
  return prompts;
}

if (DryRun) {
  const prompts = buildTurnPrompts(Turns);
  let ctx = 0;
  say(`[dry-run] 多轮计划：${Turns} 轮，每轮输出上限 ${MaxTokensPerTurn} token，上下文上限 ${ContextCap}`);
  prompts.forEach((p, i) => {
    ctx += estTokens(p);
    say(`[dry-run] 第 ${i + 1} 轮：本轮输入 ${p.length} 字 ≈${estTokens(p)} token；发送时上下文 ≈${ctx} token（+历史输出≤${i * MaxTokensPerTurn}）→ 合计上限 ≈${ctx + i * MaxTokensPerTurn}`);
    ctx += MaxTokensPerTurn; // 按输出上限预估历史增长
    if (ctx > ContextCap) say(`[dry-run] ⚠ 第 ${i + 1} 轮后预计上下文超上限 ${ContextCap}，实际运行会在此提前结算收尾`);
  });
  say(`[dry-run] 第一轮 prompt 预览：${prompts[0].slice(0, 120)}…`);
  say(`[dry-run] 第二轮追问预览：${prompts[1]?.slice(0, 120) ?? '(无)'}…`);
  process.exit(0);
}

// ---------- 实际运行（停推理期间禁止执行到这里） ----------
if (process.env.FLOP_MT_ENABLE !== '1') {
  say('multi-turn-run 未启用：需 FLOP_MT_ENABLE=1 才实际开通道（防误跑）。离线验证请用 --dry-run。');
  process.exit(2);
}
if (!Miner || !Endpoint || !Addr || !KStore) { say('参数不全：--miner --endpoint --addr --kstore 必填'); process.exit(1); }
// 顶层异常也要写进 run 日志（2026-12-18：try 之前的 kstore/连接异常只打控制台，日志只有首行看不出死因）
for (const ev of ['unhandledRejection', 'uncaughtException']) {
  process.on(ev, (e) => { try { say(`SESSION_FAILED ${ev}: ${e?.stack ?? e}`); } catch { } process.exit(1); });
}

const require = createRequire(import.meta.url);
const sdk = await import('@flop-labs/sdk');
const cc = sdk.computeChannel;
const profile = sdk.getFlopNetworkProfile('testnet');
say(`钱包 ${Addr} | 矿工 ${MinerName} | 模型 ${Model} | 押金上限 ${MaxFlop} FLOP | 计划 ${Turns} 轮 × ≤${MaxTokensPerTurn} token`);

// session wallet（未加密，prepare-wallet.mjs 生成；只读文件加载 pair，不打印任何密钥内容）
const { Keyring } = require('@polkadot/keyring');
const { cryptoWaitReady } = require('@polkadot/util-crypto');
await cryptoWaitReady();
const pair = new Keyring({ type: 'sr25519', ss58Format: 42 }).addFromJson(JSON.parse(readFileSync(KStore, 'utf8')));
pair.decodePkcs8();
if (pair.address !== Addr) { say(`SESSION_FAILED session wallet 地址不匹配`); process.exit(1); }

const rpcUrl = process.env.FLOP_RPC_URL || profile.rpc;
// 日志只记 host，GetBlock 这类带 token 的 URL 不能整串落日志
let rpcHost = rpcUrl; try { rpcHost = new URL(rpcUrl).host; } catch {}
say(`RPC host: ${rpcHost}${process.env.FLOP_RPC_URL ? '（FLOP_RPC_URL 指定）' : '（官方默认）'}`);
const client = await sdk.FlopClient.createWithKeypair(rpcUrl, pair, { expectedGenesisHash: profile.expectedGenesisHash });
let session = null;
let channelId = null;
let doneTurns = 0;
let totalGn = 0n;
try {
  // 模型身份+价格（照 CLI directLane：catalog → directModelFromCatalog → 链上 measuredRoot）
  const catalog = await cc.fetchCatalog(profile.gateway, fetch);
  const entry = catalog.find((c) => c.id === Model);
  if (!entry) throw new Error(`模型 ${Model} 不在 gateway catalog`);
  const ctxLen = entry.context_length || entry.contextLength || 0;
  if (!process.env.FLOP_MT_CONTEXT_CAP && ctxLen > 0) {
    ContextCap = Math.floor(ctxLen * 0.88);
    say(`模型上下文上限 ${ctxLen}，本单上下文保护上限设为 ${ContextCap}`);
  }
  const model = cc.directModelFromCatalog(entry, Miner);
  const head = await client.api.rpc.chain.getFinalizedHead();
  const at = await client.api.at(head);
  const PRECISIONS = { 0: 'Fp32', 1: 'Fp16', 2: 'Bf16', 3: 'Fp8', 4: 'Int8' }; // 与 CLI 一致性需实测核对，见报告风险项
  const rawRoot = await at.query.modelRegistry.measuredRoots(model.identity.modelHash, PRECISIONS[model.identity.precision] ?? model.identity.precision);
  if (!rawRoot?.isSome) throw new Error('模型无 finalized measured root');
  const identity = { ...model.identity, measuredRoot: rawRoot.unwrap().toU8a(true) };

  const journalDir = join(DIR, 'logs', `mt-journal-${Addr.slice(0, 8)}`);
  mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  const journal = new cc.FileSpendJournal(journalDir, client.api.genesisHash.toHex().toLowerCase(), pair.address);
  const escrow = BigInt(Math.round(MaxFlop * 1e6)) * 10n ** 12n;
  // enclave key 现查现钉，绕开报价过期/nonce已用（2026-12-19）
  let enclaveKey;
  try {
    const { randomBytes } = await import('node:crypto');
    const r = await fetch(`${Endpoint}/session/info-proof`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challenge: randomBytes(32).toString('hex') }), signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    if (j.enclave_key) enclaveKey = Uint8Array.from(Buffer.from(j.enclave_key, 'hex'));
    say(`enclave key 现查: ${enclaveKey ? '✓' : '✗'}`);
  } catch (e) { say(`enclave key 现查失败: ${e.message}`); }
  const windowSeconds = Math.min(4 * 3600, Turns * (TurnTimeoutSec + 60) + 1800);
  session = await cc.LongSession.open({
    api: client.api,
    submitter: new cc.FlopChainSubmitter(client.api, client.signer, true),
    journal,
    miner: Miner,
    endpoint: Endpoint,
    modelIdentity: identity,
    windowSeconds: 3600,
    minOfferWindowSeconds: 1200,
    maxLockSeconds: 7200,
    maxChannelPlanck: escrow,
    minChannelPlanck: escrow,          // 开通道即锁满押金，凭证上限 = 押金
    topUpPlanck: 'required',
    budgetPlanck: escrow,              // 总预算锁死 = 押金，绝不超支（链上手续费另计，KeepGas 预留）
    maxTurns: 1024,
    worstCaseTurnGn: (env) => cc.worstCaseTurnGn(model.price, model.contextLength, env),
    turnTimeoutSeconds: TurnTimeoutSec,
    // 不设 indexerUrl：只裸开，避免报价nonce已用/过期（2026-12-19）
    enclaveKey,
    walletEvidence: true,
    maxFeeMultiplierRaw: 0n, // 2026-12-19 新50测试：用户下令100x也跑，关SDK费率天花板
  });

  // WS 保活（2026-12-19：官方 RPC 一单断6次，结算时断导致合作结算失败）：每20秒查一次 finalized head 防空闲掐断
  const heartbeat = setInterval(() => { client.api.rpc.chain.getFinalizedHead().catch(() => {}); }, 20000);
  heartbeat.unref?.();
  const prompts = buildTurnPrompts(Turns);
  const messages = [];
  for (let i = 0; i < Turns; i++) {
    const ctxEst = messages.reduce((n, m) => n + estTokens(m.content), 0) + estTokens(prompts[i]);
    if (i > 0 && ctxEst + MaxTokensPerTurn > ContextCap) {
      say(`上下文估算 ${ctxEst} 接近上限 ${ContextCap}，提前结算收尾（已完成 ${doneTurns} 轮）`);
      break;
    }
    messages.push({ role: 'user', content: prompts[i] });
    let streamed = '';
    const t0 = Date.now();
    let result;
    const turnRequestId = randomUUID();   // 重试复用同一requestId，SDK journal回放防重复计费
    for (let attempt = 1; ; attempt++) {   // 每轮重试：WS断线重连后同通道续跑（2026-12-19 第2单10轮断线退出）
      try {
        streamed = '';
        result = await session.turn(
          { version: cc.STRUCTURED_CHAT_TURN_VERSION, model: Model, messages: [...messages], max_tokens: MaxTokensPerTurn },
          { requestId: turnRequestId, onText: (t) => { streamed += t; } },
        );
        break;
      } catch (e) {
        say(`第${i + 1}轮第${attempt}次失败：${String(e?.message ?? e).slice(0, 300)}`);
        // SDK 规则（long-session.js runTurn）：只有 MinerTurnRejectedError（矿工开跑前拒绝、
        // 未签 leaf）通道还活着，可同通道重试；其它失败（524/断线等）SDK 已 retire 通道且
        // noCooperative=true，再调 turn 只会试图开新通道撞 lifetime budget（第7单实测），
        // 必须立刻停轮、走结算/补结算，不许重试。
        const rejectedBeforeServing = e?.name === 'MinerTurnRejectedError';
        if (attempt >= 8 || !rejectedBeforeServing) throw e;
        await new Promise(r => setTimeout(r, 5000));
      }
    }
    channelId = result.channelId;
    const reply = streamed || new TextDecoder().decode(result.receipt.output ?? new Uint8Array());
    messages.push({ role: 'assistant', content: reply });
    doneTurns++;
    totalGn += result.receipt.gN ?? 0n;
    say(`第 ${i + 1}/${Turns} 轮完成：${Math.round((Date.now() - t0) / 1000)}s，回复 ${reply.length} 字，G_n=${result.receipt.gN}，累计 G_n=${totalGn}，通道 "channel": "${channelId}"`);
  }

  let report;
  for (let attempt = 1; ; attempt++) {   // 结算重试：WS断/矿工慢签都不放弃，最多30次
    try { report = await session.close(); break; }
    catch (e) {
      say(`结算第${attempt}次失败：${e?.message ?? e}`);
      if (attempt >= 30) throw e;
      await new Promise(r => setTimeout(r, 3000)); // WsProvider 1秒自动重连，3秒后重试结算
      try { await session.recover(); } catch {}
    }
  }
  session = null;
  const orphaned = report.channels.filter((c) => c.state === 'orphaned');
  say(JSON.stringify({
    cooperative: orphaned.length === 0,
    settle_tx: report.channels.find((c) => c.settleTx)?.settleTx ?? '0x0',
    channel: channelId,
    verified_turns: doneTurns,
    total_gn: totalGn.toString(),
    debited_flop: Number(report.debited) / 1e18,
    unresolved: report.unresolved.length,
    orphaned: orphaned.map((c) => c.channelId ?? c.id),
  }));
  if (orphaned.length) say(`⚠ ${orphaned.length} 个通道未合作结算，留待 refund-stuck 超时退款：${orphaned.map((c) => c.channelId ?? c.id).join(',')}`);
} catch (e) {
  say(`SESSION_FAILED ${e?.message ?? e}`);
  if (channelId) say(`"channel": "${channelId}" 已完成 ${doneTurns} 轮，通道留待 refund-stuck 处理，勿重复开通道`);
  // 任一轮失败：尝试合作结算已完成轮次
  if (session) {
    try {
      const report = await session.close();
      say(`失败后合作结算完成：debited=${Number(report.debited) / 1e18} FLOP，orphaned=${report.channels.filter((c) => c.state === 'orphaned').length}`);
    } catch (e2) { say(`失败后结算也失败：${e2?.message ?? e2}，通道 ${channelId ?? '(未知)'} 交 refund-stuck`); }
  }
  process.exitCode = 1;
} finally {
  try { await client.disconnect(); } catch { }
}
