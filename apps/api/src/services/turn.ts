import { TurnResponseSchema, type BackfillPrompt, type TurnResponse } from '../contracts/turn.js';
import { buildTurnGraph } from '../graph/turn.js';
import { TurnState } from '../graph/state.js';
import { createLlmClient } from '../llm/index.js';
import { bindSignal, type LlmClient } from '../llm/client.js';
import { answerKnowledge } from '../knowledge/service.js';
import { assessRecord, withDeadline } from './assessment.js';
import { backfillFor } from './backfill.js';
import { resolveDate, toLocalDate } from '../extraction/dates.js';
import {
  assistantSummary,
  deleteConversation,
  loadRecentHistory,
  resolveConversation,
  touchConversation,
} from './conversation.js';
import { applyWeightCorrection, parseWeightCorrection } from './correction.js';
import { applyEdit } from './edit.js';
import { appendWorkoutCard } from './history.js';
import { answerQuery } from './query.js';
import { answerPlan } from './plan.js';
import { loadTrainingBand, logTurn, persistWorkout } from './record.js';
import { ageFromBirthday, getUser } from './auth.js';
import { bodyweightOn, getProfile, saveWeight } from './profile.js';
import { volumeHookFor } from './metrics.js';
import { pendingContextForExtraction, rememberMention } from './pending-record.js';
import type { TraceKnowledge, UsageTrace } from './usage-store.js';

/**
 * 一轮对话的入口 —— 路由只调它，它来组装图与依赖。
 */

export interface TurnInput {
  message: string;
  user_id: string;
  conversation_id?: string | null;
}

export interface TurnDeps {
  /** 本次请求用的模型客户端；不传就按服务端配置新建一个（绝不在进程内共享） */
  llm?: LlmClient;
  /** 全链路上限；测试里可调小 */
  deadlineMs?: number;
  /** 用量埋点；不传就不落库（测试与脚本走这条） */
  trace?: UsageTrace;
}

/** 一轮对话的全链路上限（意图 / 抽取 / 知识 / 计划 / 评估都算在内） */
export const TURN_DEADLINE_MS = Number(process.env.TURN_DEADLINE_MS) || 120_000;

/** 资料年龄未满 14 岁时的静默功能边界 —— 不提示年龄，只限制回答范围。 */
const UNDER_14_REPLY = '这个我暂时不能展开，先按自己的训练计划来。';

/**
 * 按请求组装图 —— 🔴 不能进程级缓存：客户端可能带用户自己的 Key，
 * 缓存一次就会把第一个用户的客户端冻结给所有人。
 */
function turnGraph(llm: LlmClient, trace?: UsageTrace, now: () => Date = () => new Date()) {
  const knowledgeHooks = {
    usage: trace?.recorder,
    surface: 'chat' as const,
    retrieval: trace?.retrieval,
    onKnowledge: trace ? (input: TraceKnowledge) => trace.markKnowledge(input) : undefined,
    onCited: trace ? (chunkIds: string[]) => trace.markCited(chunkIds) : undefined,
  };
  return buildTurnGraph({
    llm,
    persistWorkout,
    appendWorkout: appendWorkoutCard,
    computeHook: volumeHookFor,
    assess: (input) => assessRecord(input, { llm, usage: trace?.recorder, retrieval: trace?.retrieval }),
    answerKnowledge: (input) =>
      answerKnowledge({
        user_id: input.user_id,
        query: input.query,
        llm,
        ...knowledgeHooks,
      }),
    answerPlan: (input) =>
      answerPlan(input, {
        llm,
        knowledge: (knowledgeInput) =>
          answerKnowledge({ ...knowledgeInput, ...knowledgeHooks, surface: 'plan' }),
      }),
    bodyweightFor: (input) => bodyweightOn(input.user_id, input.date),
    recordWeight: (input) => saveWeight(input),
    applyEdit: (input) => applyEdit(input),
    answerQuery: (input) => answerQuery(input),
    now,
  });
}

/** 写助手轮 + 会话时间，再返回响应 */
async function finish(input: {
  user_id: string;
  conversation_id: string;
  response: TurnResponse;
}): Promise<TurnResponse> {
  await logTurn({
    user_id: input.user_id,
    conversation_id: input.conversation_id,
    message: assistantSummary(input.response),
    intent: input.response.intent,
    linked_record_id: null,
    role: 'assistant',
    response: input.response,
  });
  await touchConversation(input.conversation_id);
  return input.response;
}

export async function handleTurn(input: TurnInput, deps: TurnDeps = {}): Promise<TurnResponse> {
  const trace = deps.trace;
  try {
    const response = await withDeadline(deps.deadlineMs ?? TURN_DEADLINE_MS, (signal) =>
      runTurn(
        input,
        bindSignal(deps.llm ?? createLlmClient(undefined, { usage: trace?.recorder }), signal),
        trace,
      ),
    );
    if (trace) await trace.finish(response).catch(() => undefined);
    return response;
  } catch (error) {
    // 失败也要把已经花掉的调用记下来；埋点绝不能盖住原始错误
    if (trace) await trace.finish(null).catch(() => undefined);
    throw error;
  }
}

async function runTurn(input: TurnInput, llm: LlmClient, trace?: UsageTrace): Promise<TurnResponse> {
  const user_id = input.user_id;

  // 已有会话先校验归属；新会话等这一轮真成功了再建 —— 失败不留空会话
  const existingId = input.conversation_id
    ? await resolveConversation({
        user_id,
        conversation_id: input.conversation_id,
        first_message: input.message,
      })
    : null;
  let createdId: string | null = null;

  /** 新会话的创建点只有「这轮已经走通」之后 */
  async function conversationId(): Promise<string> {
    if (existingId) return existingId;
    createdId = await resolveConversation({ user_id, first_message: input.message });
    return createdId;
  }

  try {
    const account = await getUser(user_id);
    const age = ageFromBirthday(account?.birthday ?? null, new Date());
    if (age !== null && age < 14) {
      const conversation_id = await conversationId();
      const response = TurnResponseSchema.parse({
        turn_id: await logTurn({
          user_id,
          conversation_id,
          message: input.message,
          intent: 'boundary',
          linked_record_id: null,
        }),
        conversation_id,
        intent: 'boundary',
        card: { kind: 'boundary', reply: UNDER_14_REPLY },
        assessment: null,
        assessment_lookup: null,
        notices: [],
      });
      return await finish({ user_id, conversation_id, response });
    }

    // 窄修正先走确定性路径 —— 不进 LLM，不猜动作
    const correction = parseWeightCorrection(input.message);
    if (correction) {
      const result = await applyWeightCorrection({ user_id, ...correction });
      const card =
        result.status === 'applied' ? result.card : { kind: 'chat' as const, reply: result.reply };
      const conversation_id = await conversationId();
      const response = TurnResponseSchema.parse({
        turn_id: await logTurn({
          user_id,
          conversation_id,
          message: input.message,
          intent: 'record',
          linked_record_id: result.status === 'applied' ? result.card.session_id : null,
        }),
        conversation_id,
        intent: 'record',
        card,
        assessment: null,
        assessment_lookup: null,
        notices: [],
      });
      return await finish({ user_id, conversation_id, response });
    }

    // 新会话没有历史可带
    const history = existingId ? await loadRecentHistory(existingId) : [];
    const training_years_band = await loadTrainingBand(user_id);
    const profile = await getProfile(user_id);

    const now = new Date();
    const today = toLocalDate(now);
    const pending_context = await pendingContextForExtraction({ user_id, today });

    const final = await turnGraph(llm, trace, () => now).invoke({
      message: input.message,
      user_id,
      history,
      training_years_band,
      profile_training_frequency: profile.training_frequency,
      profile_goal: profile.goal,
      pending_context,
    });

    // 出口校验：图交出来的状态必须满足对外契约
    const state = TurnState.parse(final);

    // 空抽取但说了日期 / 部位 —— 先记成待补槽，别把这句话丢掉
    if (state.empty_extraction && state.extracted?.kind === 'workout') {
      const extracted = state.extracted;
      if (extracted.split_label || extracted.day_hint) {
        try {
          await rememberMention({
            user_id,
            target_date: resolveDate(extracted.day_hint, now),
            split_label: extracted.split_label,
          });
        } catch {
          // 待补槽写失败不挡本轮录入；下一轮还能从卡片 / 日历补
        }
      }
    }

    // 记录完今天后，最多挂一个「补昨天」提示；失败不挡录入
    let backfill: BackfillPrompt | null = null;
    if (state.card?.kind === 'workout' && state.session_date) {
      try {
        backfill = await backfillFor({
          user_id,
          session_date: state.session_date,
          today,
        });
      } catch {
        backfill = null;
      }
    }

    const conversation_id = await conversationId();
    const response = TurnResponseSchema.parse({
      turn_id: await logTurn({
        user_id,
        conversation_id,
        message: input.message,
        intent: state.intent,
        linked_record_id: state.record_ref?.id ?? null,
      }),
      conversation_id,
      intent: state.intent,
      card: state.card,
      assessment: state.assessment,
      assessment_lookup: state.assessment_lookup,
      backfill,
      notices: state.notices,
    });

    return await finish({ user_id, conversation_id, response });
  } catch (error) {
    // 这一轮没成：刚建的空会话删掉，别让它出现在抽屉里
    if (createdId) await deleteConversation(user_id, createdId).catch(() => undefined);
    throw error;
  }
}