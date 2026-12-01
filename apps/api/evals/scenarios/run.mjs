#!/usr/bin/env node
/**
 * 跑产品级场景评测 —— 先读根 `.env`，确保 tests.jsonl 存在，再调本地 promptfoo CLI。
 *
 * 用法：
 *   pnpm scenarios:eval            # 没有 tests.jsonl 时用 tests.template.jsonl
 *   pnpm scenarios:eval view       # 跑完打开 promptfoo view
 *   pnpm scenarios:eval --no-cache # 强制重跑
 *
 * 私有数据集放 docs/evals/datasets/，拷到本目录的 tests.jsonl 即可覆盖模板。
 * 🔴 不进 CI / check-dev.sh：它要真模型、真库、真服务。
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const envPath = join(here, '../../../../.env');
if (existsSync(envPath)) loadEnvFile(envPath);

const tests = join(here, 'tests.jsonl');
if (!existsSync(tests)) {
  copyFileSync(join(here, 'tests.template.jsonl'), tests);
  console.log('没有 tests.jsonl —— 先用 tests.template.jsonl（公开样例）');
}

const require = createRequire(import.meta.url);
// promptfoo 的 exports 不暴露 package.json —— 从主入口反推同目录的 CLI
const entrypoint = join(dirname(require.resolve('promptfoo')), 'entrypoint.js');
const config = join(here, 'promptfooconfig.yaml');

const args = process.argv.slice(2);
const wantView = args[0] === 'view';
const passthrough = wantView ? args.slice(1) : args;
const run = (argv) =>
  spawnSync(process.execPath, [entrypoint, ...argv], { stdio: 'inherit', env: process.env });

const result = run(['eval', '-c', config, ...passthrough]);
if (!wantView) process.exit(result.status ?? 1);

// `view` 不收 `-c`（它按目录找本地结果库），只认端口等少量参数
run(['view', '-y']);
process.exit(result.status ?? 1);
