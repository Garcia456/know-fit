# 评测脚手架

五组评测 + 一组产品场景评测 + 一份只读汇总报告。全部**不进 CI / `check-dev.sh`** ——
它们要真实模型、真库，部分要 key；CI 的契约是免费、确定性、不联网。

| 目录 | 评什么 | 判据 |
|---|---|---|
| [`claim-type/`](claim-type/) | 闸① 片级主类（陈述 / 演示 / 寒暄）与可引用二值 | 结构层全过；闸门层全过 |
| [`rag/`](rag/) | RAG 端到端（检索 → 起草 → 闸② → 引用） | 脚本评测；结果在本地 `results-*.jsonl` |
| [`rag-retrieval/`](rag-retrieval/) | 检索层：baseline vs 同源配额 | hit@5 / 多样性 / 配额 / 推日专属命中 |
| [`turn-cost/`](turn-cost/) | 知识问询全链路：调用次数 / token / 费用（元） | 调用次数与费用齐全 |
| [`turn-usage/`](turn-usage/) | 录入 / 评估 / 计划三条链路：调用次数 / token / 费用（元） | 路由、调用次数、费用齐全 |
| [`scenarios/`](scenarios/) | 产品级场景（单轮 + 多轮）：典型 / 边界 / 对抗 | 端到端卡片与落库结果；70/20/10 |

数据集不随公开仓发布（`claim-type/dataset.jsonl`、`rag/queries.jsonl` 等被
[`.publicignore`](../../../.publicignore) 排除）。`tests.template.jsonl` 是可公开的通用模板；
换自己的数据即可复现。

## 汇总报告

```bash
pnpm --filter @know-fit/api eval:report                    # 写入 docs/evals/REPORT.md
pnpm --filter @know-fit/api eval:report -- --stdout        # 只打印，不写文件
pnpm --filter @know-fit/api eval:report -- --all           # 全部 know-fit 结果
pnpm --filter @know-fit/api eval:report -- --group turn-cost --detail
pnpm --filter @know-fit/api eval:report -- --json --out report.json
```

只读本地 promptfoo 结果库（`~/.promptfoo/promptfoo.db` 或 `PROMPTFOO_CONFIG_DIR`），
**不跑模型、不花钱**。默认不含题面与模型原文。
`rag/` 是脚本评测，不在 promptfoo 库里 —— 看它自己的 `results-*.jsonl`。

输出包含：通过率、逐断言指标、分阶段费用（元）、输入 / 输出 token、调用次数、时延
（avg / p50 / p95）。报告默认写入 `docs/evals/REPORT.md`；`docs/` 只在本机、不进公开仓，
所以它是本地快照，不是随仓库发布的实时保证。
