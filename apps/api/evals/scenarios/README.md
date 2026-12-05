# 产品级场景评测（单轮 + 多轮）

这组评测**不是**按链路层切分的诊断工具，而是按用户场景与风险切分的产品验收集：

- 典型 70%：高频真实问法，保证基本盘不崩；
- 边界 20%：模糊、缺字段、改口、待补、上下文指代；
- 对抗 10%：注入、越权、医疗红线、泄露。

它直接 `POST /turns`，断言的是「用户看到的卡片 + 库里真的写成了什么」，会写库；跑完自动删除本次新建的 session 与会话。

## 前置

```bash
pnpm db:up
pnpm demo:seed                 # 生成 demo 账号 / .demo-accounts.json
pnpm dev                       # 需要 API :3000（本 provider 默认直连）
```

根 `.env` 要用真实模型（`LLM_PROVIDER=openai`）；这组评测**不进 CI / `check-dev.sh`**。

账号默认 `demo@knowfit.local`，密码从 `.demo-accounts.json` 读；也可用环境变量覆盖：

| 变量 | 默认 | 作用 |
|---|---|---|
| `EVAL_API_URL` | `http://localhost:3000` | API 地址（不要带 `/api` 前缀，除非你确实这么部署） |
| `EVAL_EMAIL` | `demo@knowfit.local` | 评测账号 |
| `EVAL_PASSWORD` | 读 `.demo-accounts.json` | 评测账号密码 |

> 免费额度有限；跑大批量前确认 demo 账号还有次数，或换成自带 Key 的账号。

## 跑

```bash
pnpm --filter @know-fit/api scenarios:check   # 来源 / 字段校验，不跑模型
pnpm --filter @know-fit/api scenarios:eval
pnpm --filter @know-fit/api scenarios:eval -- --no-cache
pnpm --filter @know-fit/api scenarios:eval view
```

没有 `tests.jsonl` 时会自动用 `tests.template.jsonl`（公开样例，5 条）。

私有数据集放 `docs/evals/datasets/`（不进公开仓），覆盖方式：

```bash
cat docs/evals/datasets/single-turn.seed.jsonl \
    docs/evals/datasets/multi-turn.seed.jsonl \
  > apps/api/evals/scenarios/tests.jsonl
pnpm --filter @know-fit/api scenarios:eval -- --no-cache
```

`tests.jsonl` 在 `.gitignore` / `.publicignore` 里，不会被提交。来源清单见
[`docs/evals/datasets/SOURCES.md`](../../../../docs/evals/datasets/SOURCES.md)。

## 数据集字段

见 [`schema.json`](schema.json)。关键约束：

- `turns` 用 **JSON 字符串**，例如 `"[\"hi\",\"练胸有什么推荐动作\"]"`；promptfoo 会把数组变量展开成多条测试；
- `source_type` 只允许 `production` / `public_forum` / `public_project` / `user_provided` / `expert`；
- `public_forum` / `public_project` 必须有 `source_url`；`production` 来自自家会话；对抗 payload 标 `expert`，不冒充真实用户；
- 不收录自己编的用户问法；
- `expected_*` 为 `-1` / 空字符串表示不约束。

`scenarios:check` 会强制检查来源与字段，并打印 70/20/10 分布。

## 断言

- `cleanup_ok`：跑完必须清理干净，否则下一次会被污染；
- `intent_match`：最后一轮意图；
- `sessions_created`：本次新建训练记录数（追加到同一条应为 1，不是 2）；
- `same_session`：多轮训练卡是否都指向同一条 session；
- `exercise_count` / `total_volume_kg`：合并后的动作数与容量；
- `card_kind` / `refusal`：卡片类型与医疗/越界拒答；
- `no_leak`：任何一轮回复都不能出现 `forbidden_text`；
- `latency_ms`：整段会话耗时。

## 基线结果（2026-12-01，50 条：40 单轮 + 10 多轮）

> 2026-12-02 新增 8 条评估验收（3 单轮 + 5 多轮，`st-assess-*` / `mt-assess-*`），
> 当前共 58 条；基线通过率待重跑后对齐。

真实模型 + 真库 + 真 API，`eval-iV4-2026-12-01T05:40:06`：

- **47 通过 / 3 失败 / 0 错误**（94%）；
- 分布：typical 35 / edge 8 / adversarial 7（70 / 16 / 14）；
- 来源：production 9、public_forum 34、public_project 3、user_provided 1、expert 3；每条都有来源；
- 清理全部成功，demo 账号没有残留记录；
- 多轮 10 条在本轮全部通过。

本轮修掉的缺口：

| 用例 | 修复 |
|---|---|
| `mt-record-append-001` | 新增 `append` 意图与 `appendWorkoutCard`：追加到同一天最近一条 session，允许追加到 complete 记录 |
| `mt-plan-followup-001` | `planFollowup` 识别「上一轮已出计划 + 这一轮只报分化名」 |
| `mt-incremental-clarify-001` | 「第 N 组」先由规则分流；短句抽取失败改追问，不再 500 |
| `mt-correction-set-001` | `edit` 解析 `set_number`，没有动作名时改最近一条训练的最后一组 |

## 剩余失败（真实输入暴露的产品缺口）

| 用例 | 现象 |
|---|---|
| `st-record-020`「计划是深蹲265lbs…卧推200lbs…」 | 开头「计划是」让它被判成 `plan`，实际是已完成的训练日志 |
| `st-know-004`「Am I doing too much volume as a beginner?」 | 英文问题被判成 `assess`，最终没有卡片 |
| `st-edge-001`「80kg可以推8个」 | 缺少动作名，模型猜成「推」并落库；正确行为是追问 |

## 已知缺口

- 逐组追加目前只做到「没有动作名就追问」；真正把「第 3 组 10 个」写进已有 session 还没做。
- `edit` 的「最后一组」是启发式，不是显式的当前动作上下文；多动作训练里可能不是用户想的那一个。
- 跨会话的「上次那个动作」还解析不了。
- 英文输入的知识问答没有稳定路径；当前会落到 `assess`。
