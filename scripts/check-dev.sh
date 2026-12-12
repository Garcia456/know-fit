#!/usr/bin/env bash
# 执行闸门：起库 → 迁移 → verify → 构建 → 探活 → 端到端。
# 用法：bash scripts/check-dev.sh
# 退出码：0 = 全过；非 0 = 有失败（代码坏掉时必须非零退出）。
# 需要 Docker Desktop；SKIP_DB_UP=1 跳过 db:up（CI 里库由 services: 提供）。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

WEB_URL="http://localhost:5173/"
HEALTH_URL="http://localhost:5173/api/health"
DEV_PID=""
FAILED=0

bold() { printf '\n\033[1m== %s ==\033[0m\n' "$1"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$1"; FAILED=1; }
hint() { printf '    \033[33m%s\033[0m\n' "$1"; }

# 跨平台杀进程树（Windows 上 pnpm 会拉起子进程，只 kill 父进程会留孤儿）
kill_tree() {
  local pid="$1"
  [ -z "$pid" ] && return 0
  if command -v taskkill >/dev/null 2>&1; then
    taskkill //F //T //PID "$pid" >/dev/null 2>&1 || true
  else
    pkill -P "$pid" >/dev/null 2>&1 || true
    kill "$pid" >/dev/null 2>&1 || true
  fi
}

cleanup() {
  if [ -n "$DEV_PID" ]; then
    bold "收尾：停掉 dev server"
    kill_tree "$DEV_PID"
  fi
}
trap cleanup EXIT

wait_for_http() { # url  label  tries
  local url="$1" label="$2" tries="${3:-40}" i
  for ((i = 1; i <= tries; i++)); do
    if curl -fsS -o /dev/null "$url" 2>/dev/null; then
      ok "$label 可达（$url）"
      return 0
    fi
    sleep 1
  done
  bad "$label 不可达（$url，等了 ${tries}s）"
  return 1
}

# ── 1/4 数据库：起库 → 迁移 → 断言扩展、索引与记录表 ──
# 迁移必须在这里跑：vector 扩展由 0000_enable_vector.sql 创建，空卷上不跑它 db:check 必失败。
# 必须在 pnpm verify 之前：有测试要连真库，先 verify 会在干净克隆上假失败。
bold "1/4  数据库（pnpm db:up && pnpm db:migrate && pnpm db:check）"
DB_READY=1
if [ "${SKIP_DB_UP:-}" = "1" ]; then
  ok "SKIP_DB_UP=1 —— 容器由外部提供（CI 的 services:）"
else
  if pnpm db:up; then
    ok "容器已起"
  else
    bad "pnpm db:up 失败"
    hint "Docker Desktop 启动了吗？"
    DB_READY=0
  fi
fi

if [ "$DB_READY" = "1" ]; then
  if pnpm db:migrate; then
    ok "迁移已应用（vector 扩展 + smoke 表 + 6 张记录表）"
    if pnpm db:check; then
      ok "数据库检查通过"
    else
      bad "pnpm db:check 失败"
    fi
  else
    bad "pnpm db:migrate 失败"
    hint "drizzle.config.ts 的 DATABASE_URL 对吗？"
  fi
fi

# ── demo 凭据：轮换过密码后，本地 e2e 仍用同一组账号 ──
# 凭据文件只在本地生成；CI 没有它，回退迁移 0009 的默认密码。
if [ -f .demo-accounts.json ]; then
  # 新卷 / 重跑迁移会把 demo 密码写回默认值，先按凭据文件同步一次
  if [ "$DB_READY" != "1" ]; then
    hint "数据库未就绪，跳过 demo 账号同步"
  elif node --env-file-if-exists=.env scripts/seed-demo-users.mjs >/dev/null; then
    E2E_PASSWORD="$(node -e "const fs=require('fs');const j=JSON.parse(fs.readFileSync('.demo-accounts.json','utf8'));process.stdout.write(j.accounts?.['demo@knowfit.local']?.password ?? '')")"
    if [ -n "$E2E_PASSWORD" ]; then
      E2E_EMAIL="demo@knowfit.local"
      export E2E_EMAIL E2E_PASSWORD
      ok "e2e 使用 .demo-accounts.json 的 demo 凭据"
    else
      bad "凭据文件里没有 demo@knowfit.local"
    fi
  else
    bad "demo 账号同步失败"
  fi
else
  hint "没有 .demo-accounts.json —— e2e 用迁移默认密码（本机可跑 pnpm demo:seed）"
fi

# ── 2/4 代码正确性闸门：typecheck + lint + test ──
bold "2/4  pnpm verify （typecheck && lint && test）"
# CLAUDE.md 与 AGENTS.md 是同一份内容的两个副本（Windows 无法建符号链接），这里挡住分叉。
if cmp -s AGENTS.md CLAUDE.md; then
  ok "AGENTS.md 与 CLAUDE.md 一致"
else
  bad "AGENTS.md 与 CLAUDE.md 已分叉 —— 改完记得 cp AGENTS.md CLAUDE.md"
fi
if pnpm verify; then
  ok "pnpm verify 通过"
else
  bad "pnpm verify 失败"
fi

# 前端构建：类型通过不代表能产出构建产物。
if pnpm --filter @know-fit/web build; then
  ok "web 构建通过（pnpm --filter @know-fit/web build）"
else
  bad "web 构建失败"
fi

# ── 3/4 前后端能起：pnpm dev + 探活 ──
bold "3/4  pnpm dev 起前后端，并探活"
if command -v curl >/dev/null 2>&1; then
  # 端口已被占用时先记一笔，避免把上一个 dev server 误当成这次启动的。
  if curl -fsS -o /dev/null "$HEALTH_URL" 2>/dev/null; then
    hint "注意：端口上已有服务在响应 —— 本步骤可能探到的不是本次启动的进程"
  fi

  # 三个 provider 显式写死 fake：闸门不联网、不需要 key；显式设置是为防外部环境变量覆盖默认值。
  # 注册验证码写 outbox（e2e 从这里读码）；额度、邀请码、KEK 均为测试固定值。
  # DEEPSEEK_BASE_URL 指向本机关闭端口：自带 Key 的 e2e 只验「探测失败不落库」，不需要真 Key。
  export MAIL_PROVIDER=fake
  export MAIL_OUTBOX_DIR="$ROOT/.mail-outbox"
  export PUBLIC_APP_URL="http://localhost:5173"
  export KNOWLEDGE_INVITE_CODE=dev-knowledge-invite
  export FREE_TURNS_LIMIT=20
  export KEY_ENCRYPTION_SECRET=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
  export DEEPSEEK_BASE_URL=http://127.0.0.1:9
  # 多个 e2e 脚本都要注册账号；注册 / 发码桶放大，避免脚本间互相挤爆。
  # 429 本身仍由 e2e-dev013 的独立 3101 进程用小额度验证。
  export RATE_LIMIT_REGISTER_PER_HOUR=20
  export RATE_LIMIT_REGISTER_CODE_PER_HOUR=50
  rm -f "$MAIL_OUTBOX_DIR/outbox.jsonl"

  LLM_PROVIDER=fake EMBEDDING_PROVIDER=fake RERANK_PROVIDER=fake pnpm dev >/tmp/knowfit-dev.log 2>&1 &
  DEV_PID=$!

  wait_for_http "$WEB_URL"            "web 聊天页 GET /" 40
  wait_for_http "${WEB_URL}stats"     "web 统计页 GET /stats" 10
  wait_for_http "${WEB_URL}stats/hard-sets" "web 有效组二级页 GET /stats/hard-sets" 10
  wait_for_http "${WEB_URL}data"      "web 历史页 GET /data" 10
  wait_for_http "${WEB_URL}profile"   "web 档案页 GET /profile" 10
  wait_for_http "$HEALTH_URL"         "api 健康检查 GET /api/health" 20
else
  bad "找不到 curl —— 无法探活"
fi

# ── 4/4 端到端往返：真发请求，验证路由、代理与应答契约 ──
# 与 3/4 的区别：进程活着不等于路通。
bold "4/4  端到端往返"
if [ "$FAILED" -eq 0 ]; then
  if node scripts/e2e-turn.mjs; then
    ok "端到端往返通过"
  else
    bad "端到端往返失败"
    hint "dev server 起了吗？vite 代理的 /api 重写对了吗？"
  fi

  # 走 5173 代理，再用裸 SQL 验落库。
  if node scripts/e2e-dev006.mjs; then
    ok "档案读写 / 历史读取 / 提示去重通过"
  else
    bad "档案读写 / 历史读取 / 提示去重失败"
    hint "0007 迁移跑了吗？pnpm db:migrate"
  fi

  # 走 5173 代理，再用裸 SQL 验落库。
  if node scripts/e2e-dev007.mjs; then
    ok "读聚合 / 范围统计 / 历史 / 评估缺失 / 窄修正通过"
  else
    bad "读聚合 / 范围统计 / 历史 / 评估缺失 / 窄修正失败"
    hint "0007 迁移跑了吗？pnpm db:migrate"
  fi

  # 收尾自动删除测试账号。
  if node scripts/e2e-dev008.mjs; then
    ok "用户系统端到端通过"
  else
    bad "用户系统端到端失败"
    hint "0009 迁移跑了吗？pnpm db:migrate"
  fi

  # 走 5173 代理，再用裸 SQL 验落库。
  if node scripts/e2e-dev009.mjs; then
    ok "身份 / 知识问答 / 空抽取 / 会话记录通过"
  else
    bad "身份 / 知识问答 / 空抽取 / 会话记录失败"
    hint "0010 迁移跑了吗？pnpm db:migrate"
  fi

  if node scripts/e2e-dev016.mjs; then
    ok "训练计划子图与计划卡通过"
  else
    bad "训练计划子图与计划卡失败"
    hint "0015 迁移跑了吗？pnpm db:migrate"
  fi

  if node scripts/e2e-dev018.mjs; then
    ok "区间容量查询与无数据如实回答通过"
  else
    bad "区间容量查询与无数据如实回答失败"
    hint "dev server 起了吗？"
  fi

  if node scripts/e2e-dev028.mjs; then
    ok "休息日 / 待补记录 / 补昨天提示通过"
  else
    bad "休息日 / 待补记录 / 补昨天提示失败"
    hint "0021 迁移跑了吗？pnpm db:migrate"
  fi

  # 从 outbox 读验证邮件；Key 探测指向本机关闭端口，只验失败不落库、响应不带明文。
  if node scripts/e2e-auth-quota.mjs; then
    ok "邮箱验证 / 额度 / 邀请码 / 自带 Key 通过"
  else
    bad "邮箱验证 / 额度 / 邀请码 / 自带 Key 失败"
    hint "0017–0020 迁移跑了吗？MAIL_OUTBOX_DIR 与 dev server 用的是同一个吗？"
  fi

  # 自起一个生产模式 API（3101），不依赖 3000。
  if node scripts/e2e-dev013.mjs; then
    ok "开放注册 / 限流 / 安全头通过"
  else
    bad "开放注册 / 限流 / 安全头失败"
    hint "0014 迁移跑了吗？.demo-accounts.json 与库里密码一致吗？"
  fi

  # 走替身 provider：不联网、不加载模型；只依赖库，不依赖 dev server。
  if node scripts/kb-check.mjs; then
    ok "采集转写管线通过"
  else
    bad "采集转写管线失败"
    hint "库起了吗？迁移（pnpm db:migrate）跑了吗？"
  fi

  # 同样走替身：不联网、不需要 key。
  if node scripts/kb-index-check.mjs; then
    ok "切片与索引通过"
  else
    bad "切片与索引失败"
    hint "0004 迁移跑了吗？pnpm db:migrate"
  fi

  # 用量埋点：真发一轮知识问答，再裸 SQL 验四张表（走替身，不联网）。
  if pnpm usage:check; then
    ok "用量埋点通过"
  else
    bad "用量埋点失败"
    hint "0023 迁移跑了吗？pnpm db:migrate"
  fi

  # 走替身 embedding / rerank / LLM：不联网。
  if pnpm rag:check; then
    ok "检索与引用通过"
  else
    bad "检索与引用失败"
    hint "0006 迁移跑了吗？pnpm db:migrate"
  fi
else
  hint "跳过：前面的步骤已经失败（dev server / 库未必起着）"
fi

# ── 结论 ──
if [ "$FAILED" -ne 0 ]; then
  printf '\n\033[31m执行闸门未通过。\033[0m 代码当前跑不起来。\n'
  [ -f /tmp/knowfit-dev.log ] && { echo '--- dev server 日志尾部 ---'; tail -n 30 /tmp/knowfit-dev.log; }
  exit 1
fi
printf '\n\033[32m执行闸门全部通过。\033[0m\n'
printf '  本闸门跑在 LLM_PROVIDER=fake 上，验证的是管道通，不验证模型准确率。\n'
printf '  真实模型 / ASR / 切片质量 / 检索效果需在本地另跑 llm:smoke、kb:smoke、rag:retrieval:eval。\n'