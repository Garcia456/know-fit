# 录入 / 评估 / 计划：单次问询成本

评测对象是三条真实链路，不是另一套实现：

| intent | 跑什么 | 不做什么 |
|---|---|---|
| `record` | `buildTurnGraph`：意图分类 → 抽取 → 卡片装配 | 不写 `workout_session` / `exercise_entry` / `set_entry` |
| `assess` | `buildAssessmentGraph`：检索 → 起草 → 闸② → 装配；真 embedding / rerank / LLM | 不读用户记录（用固定判定输入）、不写 `assessment` |
| `plan` | `answerPlan`：频率规则 → 训练日编排 → 知识引用 | 不把频率写回档案 |

知识问询的成本在 [`../turn-cost/`](../turn-cost/)，两边共用 `../lib/usage.ts` 的汇总口径。
费用单位是**元（人民币）**，不是美元。

## 跑

```bash
pnpm db:up
pnpm --filter @know-fit/api turn:usage:eval        # 跑一遍
pnpm --filter @know-fit/api turn:usage:eval view   # 跑完打开 promptfoo view
```

需要根 `.env` 里的真实端点 / key，以及可检索的知识库；`assess` / `plan` 会真的调用
embedding / rerank。**不进 CI / `check-dev.sh`。**

## 指标

- `intent_match`：实际路由是否等于测试集声明的 intent；
- `call_count`：各 stage 调用次数是否落在该链路的预期区间；
- `cost_complete`：调过的 stage 都算得出费用，且模型都在单价表里；
- `cost_llm` / `cost_embedding` / `cost_rerank` / `cost_total`：分阶段与合计费用；
- `tokens_input` / `tokens_output` / `calls_llm`：token 与调用次数。

`tests.template.jsonl` 是公开的通用问法模板；换自己的测试集时保持 `vars.intent`
为 `record` / `assess` / `plan` 之一即可。

## 口径提醒

- `assess` 用固定判定（默认「拉日，5200kg vs 基线 4800kg」）驱动，目的是让成本可复现，
  不依赖 demo 账号当天有没有可评估的记录；要换判定改 `provider.ts` 的 `target` 配置。
- 单价是 2026-11 快照，见 [`../turn-cost/prices.ts`](../turn-cost/prices.ts)。
- provider 没回 token 数时记 `null`，合计只是下限（`cost_incomplete`）。
