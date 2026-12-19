# FLOP 最新脚本 2026-12-19（无钱包数据）
- loop-new50.mjs 正式入口：选矿工→四验→开单→结算→补水→汇总。用法见更新日志。
- mt-new50.mjs 跑单层（GetBlock RPC、重试修复）
- recover-loop-new50.mjs 通用补结算/到期退款
- gen-new50.mjs / gen-new1.mjs 生成钱包表
- refund-run.mjs 超时退款
- prompt-gen.mjs 提示词生成（loop依赖）
- package.json 依赖清单，npm install 后可用

不含：钱包表/种子、GetBlock token（放 ~/.flop/getblock.env）、cliproxy-auth.txt 代理凭证、日志。
