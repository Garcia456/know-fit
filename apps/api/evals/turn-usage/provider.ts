/**
 * promptfoo provider —— 其余三条链路的「单次问询」成本画像：
 * 录入（record）/ 评估（assess）/ 计划（plan）。
 *
 * 知识问询在 `../turn-cost/`，这里不重复；两边共用 `../lib/usage.ts` 的汇总口径。
 *
 * 和 turn-cost 一样，**不写库、不落会话**：
 *   - record：跑真图，persistWorkout 换成内存桩；
 *   - assess：跑真评估图，resolveSession / computeTarget / persist 换成固定输入与桩，
 *     检索与闸② 仍是真函数、真模型 —— 这样成本不取决于 demo 账号今天有没有可评估的记录；
 *   - plan：跑真图，`answerPlan` 注入停用写库的频率保存，检索走真知识库。
 *
 * 🔴 这是「图怎么路由」的副本：图里新增 LLM 阶段而这里没跟上会少算，
 *    断言②（调用次数）会失败暴露。改图时这里要跟着改。
 *
 * 输出 JSON；费用单位是元（人民币）。不进 CI / check-dev.sh —— 它要真实模型与真库。
 */
import type { ApiProvider, CallApiContextParams, ProviderOptions, ProviderResponse } from 'promptfoo';
import type { AssessmentRepo } from '../../src/assessment/repo.js';
import { AssessmentState, buildAssessmentGraph } from '../../src/graph/assessment.js';
import { SINGLE_USER_ID, TurnState } from '../../src/graph/state.js';
import { buildTurnGraph } from '../../src/graph/turn.js';
import { createEmbeddingClient } from '../../src/kb/embedding.js';
import { createRerankClient } from '../../src/kb/rerank.js';
import { bindSignal } from '../../src/llm/client.js';
import { createLlmClient } from '../../src/llm/index.js';
import { createUsageRecorder } from '../../src/llm/usage.js';
import { buildVolumeHook } from '../../src/metrics/hook.js';
import { answerKnowledge } from '../../src/knowledge/service.js';
import {
  ASSESSMENT_DEADLINE_MS,
  createAssessmentRepo,
  withDeadline,
} from '../../src/services/assessment.js';
import { answerPlan } from '../../src/services/plan.js';
import { closeDb } from '../../src/services/pool.js';
import { summarizeEvalUsage, usageProviderFields } from '../lib/usage.js';

export type UsageIntent = 'record' | 'assess' | 'plan';

interface TurnUsageConfig {
  /** 用户 id；用到知识库的场景默认 demo 账号（要有可检索平台授权） */
  userId?: string;
  /** 评估场景的固定判定输入 —— 不读、不写用户记录 */
  target?: {
    session_date?: string;
    split_label?: string;
    goal?: string | null;
    body_parts?: string[];
    current?: number;
    baseline?: number;
  };
}

const EVAL_RECORD_ID = '00000000-0000-4000-9000-0000000000e1';
const EVAL_ASSESS_ID = '00000000-0000-4000-9000-0000000000e2';

// 串行执行：检索结束会关共享连接池，并发会把别的调用掐断
let tail: Promise<unknown> = Promise.resolve();

function intentOf(vars: Record<string, unknown> | undefined): UsageIntent {
  const raw = String(vars?.intent ?? '').trim();
  if (raw === 'record' || raw === 'assess' || raw === 'plan') return raw;
  throw new Error(`测试集的 vars.intent 必须是 record / assess / plan，收到「${raw}」`);
}

export default class TurnUsageProvider implements ApiProvider {
  private readonly providerId: string;
  private readonly opts: TurnUsageConfig;

  constructor(options: ProviderOptions) {
    this.providerId = options.id ?? 'know-fit-turn-usage';
    this.opts = (options.config ?? {}) as TurnUsageConfig;
  }

  id(): string {
    return this.providerId;
  }

  callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    const run = () => this.measure(prompt, intentOf(context?.vars as Record<string, unknown> | undefined));
    const result = tail.then(run, run);
    tail = result.catch(() => {});
    return result;
  }

  private async measure(prompt: string, intent: UsageIntent): Promise<ProviderResponse> {
    const startedAt = Date.now();
    const usage = createUsageRecorder();
    const llm = createLlmClient(undefined, { usage });
    const user_id = this.opts.userId ?? SINGLE_USER_ID;

    try {
      const graph = this.buildGraph(intent, llm, usage);
      const final = await graph.invoke({
        message: prompt,
        user_id,
        history: [],
        training_years_band: '3m_2y',
        profile_training_frequency: '三分化',
        profile_goal: '增肌',
      });
      const state = TurnState.parse(final);
      const summary = summarizeEvalUsage(usage);
      const fields = usageProviderFields(summary, Date.now() - startedAt);

      const detail: Record<string, unknown> = {
        card_kind: state.card?.kind ?? (state.assessment ? 'assessment' : null),
        notices: state.notices.length,
      };
      if (intent === 'record') detail.exercises = state.card_exercises.length;
      if (intent === 'assess') detail.has_source = state.assessment?.has_source ?? null;
      if (intent === 'plan') detail.has_source = state.card?.kind === 'plan' ? state.card.has_source : null;

      return {
        output: JSON.stringify({
          intent_expected: intent,
          intent_actual: state.intent,
          ok: state.card !== null || state.assessment !== null,
          detail,
          usage: summary,
        }),
        // 🔴 单位是元（人民币），不是美元
        cost: fields.cost,
        latencyMs: fields.metadata.latency_ms,
        tokenUsage: fields.tokenUsage,
        metadata: { ...fields.metadata, intent, ...detail },
      };
    } catch (e) {
      return { error: (e as Error).message };
    } finally {
      await closeDb();
    }
  }

  /** 按场景拼图 —— 每一步都调 `src/` 里的真函数，只有「不落库」的依赖换成桩 */
  private buildGraph(intent: UsageIntent, llm: ReturnType<typeof createLlmClient>, usage: ReturnType<typeof createUsageRecorder>) {
    if (intent === 'record') {
      return buildTurnGraph({
        llm,
        // 🔴 评测不写库：回一个固定 id 就够 compose_card 用
        persistWorkout: async () => ({ session_id: EVAL_RECORD_ID }),
      });
    }

    if (intent === 'assess') {
      return buildTurnGraph({
        llm,
        persistWorkout: async () => ({ session_id: EVAL_RECORD_ID }),
        assess: (input) => this.runAssess(input.user_id, input.related_record_id, llm, usage),
      });
    }

    return buildTurnGraph({
      llm,
      persistWorkout: async () => ({ session_id: EVAL_RECORD_ID }),
      answerPlan: (input) =>
        answerPlan(input, {
          llm,
          // 评测不改档案；频率仍按测试输入参与编排
          saveFrequency: async () => undefined,
          knowledge: (knowledgeInput) => answerKnowledge({ ...knowledgeInput, usage }),
        }),
    });
  }

  /**
   * 真评估图 + 固定目标 + 不落库。
   * 检索（embedding / rerank）和 LLM 都是真调用；只有「找哪条记录」和「写回执」是桩。
   */
  private async runAssess(
    user_id: string,
    related_record_id: string | null,
    llm: ReturnType<typeof createLlmClient>,
    usage: ReturnType<typeof createUsageRecorder>,
  ) {
    const cfg = this.opts.target ?? {};
    const split_label = cfg.split_label ?? '拉日';
    const session = {
      session_id: EVAL_ASSESS_ID,
      session_date: cfg.session_date ?? '2026-11-17',
      split_label,
    };
    const target = {
      ...session,
      goal: cfg.goal ?? '增肌',
      body_parts: cfg.body_parts ?? ['背部'],
      verdict: buildVolumeHook({
        current: cfg.current ?? 5200,
        baseline: cfg.baseline ?? 4800,
        split_label,
      }),
    };
    const readRepo = createAssessmentRepo({
      embedder: createEmbeddingClient(undefined, { usage }),
      reranker: createRerankClient(undefined, { usage }),
    });
    const repo: AssessmentRepo = {
      ...readRepo,
      // 固定输入：不依赖 demo 账号当天有没有「同 split 的上一次」
      resolveSession: async () => ({ status: 'ok' as const, session }),
      computeTarget: async () => ({ status: 'ok' as const, target }),
      // 🔴 评测不写库：评估卡照常装配，只把落库换成固定回执
      persist: async (input) => ({
        assessment_id: EVAL_ASSESS_ID,
        citation_ids: input.citations.map((c) => c.citation_id),
      }),
    };

    const final = await withDeadline(ASSESSMENT_DEADLINE_MS, (signal) =>
      buildAssessmentGraph({
        llm: bindSignal(llm, signal),
        repo,
        now: () => new Date(),
      }).invoke({
        user_id,
        related_record_id,
        trigger: 'explicit',
      }),
    );
    const state = AssessmentState.parse(final);
    return {
      card: state.card,
      notices: state.notices,
      lookup_status: state.lookup_status,
      missing: state.missing,
    };
  }
}
