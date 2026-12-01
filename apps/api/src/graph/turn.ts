import { END, START, StateGraph } from '@langchain/langgraph';
import {
  EditRequestSchema,
  ExtractionSchema,
  IntentResultSchema,
  QueryRequestSchema,
  WeightResultSchema,
  type SetTag,
  type Workout,
} from '../contracts/extraction.js';
import type { WorkoutCard, WorkoutCardExercise, WorkoutCardSet } from '../contracts/turn.js';
import { resolveDate } from '../extraction/dates.js';
import { bindPendingDate } from '../extraction/pending.js';
import { normalizeExerciseName } from '../extraction/normalize.js';
import { rethrowIfLlmConfig } from '../llm/errors.js';
import { computeVolume } from '../metrics/volume.js';
import { isBodyweightExercise } from '../metrics/bodyweight.js';
import { computeStatus } from '../extraction/status.js';
import { toKilograms } from '../extraction/units.js';
import {
  CHAT_SYSTEM,
  EDIT_SYSTEM,
  EXTRACTION_SYSTEM,
  INTENT_SYSTEM,
  QUERY_SYSTEM,
  WEIGHT_SYSTEM,
} from '../llm/prompts.js';
import type { PersistExerciseInput, TurnDeps } from './deps.js';
import { checkGuard } from './guard.js';
import { planFollowup } from '../plan/rules.js';
import { boundaryReply, composeNotice, refusalReply } from './replies.js';
import { TurnState, type TurnHistoryItem } from './state.js';

/** 空抽取的确定性引导 —— 不交给模型，免得它换个说法又落成记录 */
export const EMPTY_EXTRACTION_REPLY =
  '想记这次训练的话，再补一句动作和组数，比如「高位下拉 60kg×10 四组」；想聊练背的动作，也可以直接问。';

/** 追加类说法：不靠模型分类，避免「补充」被误判成 edit */
const APPEND_RE = /补充|追加|再补/;
/** 修改类说法优先于追加：把第 3 组改成 10 个是 edit */
const EDIT_RE = /改成|改为|改到|换成|更正|记错了|说错了/;
/** 「第3组10个」这类逐组追加 —— 没有动作名，后面会追问 */
const SET_FRAGMENT_RE = /第\s*[一二三四五六七八九十\d]+\s*组/;

/** 一组有多段但模型没定性时，默认按休息暂停记；明确说递减的保留 drop */
export function normalizeSetTags(tags: SetTag[] | undefined, hasDrops: boolean): SetTag[] {
  const out = [...(tags ?? [])];
  if (hasDrops && !out.includes('drop') && !out.includes('rest_pause')) {
    out.push('rest_pause');
  }
  return out;
}

/** 带指代的问题拼上一轮用户消息 —— v1 不改写 query */
export function buildKnowledgeQuery(message: string, history: TurnHistoryItem[]): string {
  const previous = [...history].reverse().find((h) => h.role === 'user')?.content;
  if (!previous) return message;
  return /这个|那个|它|这些|那些|还有|再|呢/.test(message) ? `${previous}\n${message}` : message;
}

/** 对话输入带最近 6 轮；没有历史就是这一句 */
export function buildChatInput(message: string, history: TurnHistoryItem[]): string {
  if (history.length === 0) return message;
  const lines = history.map((h) => `${h.role === 'user' ? '用户' : '助手'}：${h.content}`);
  return [`最近对话：`, ...lines, `用户：${message}`].join('\n');
}

interface PreparedWorkout {
  rows: PersistExerciseInput[];
  cards: WorkoutCardExercise[];
  status: ReturnType<typeof computeStatus>['status'];
  missing_fields: ReturnType<typeof computeStatus>['missing_fields'];
}

/** 抽取结果 → 落库行 + 卡片动作 —— 新记录与追加共用同一套归一 / 单位换算 */
async function prepareWorkout(input: {
  user_id: string;
  extracted: Workout;
  date: string;
  bodyweightFor?: TurnDeps['bodyweightFor'];
}): Promise<PreparedWorkout> {
  const normalized = input.extracted.exercises.map((ex) => {
    const norm = normalizeExerciseName(ex.raw_name);
    return { ex, norm, isBodyweight: isBodyweightExercise(norm.exercise_id) };
  });

  // 自重动作按「体重 + 额外负重」算容量；查不到体重就只记自重、不编数
  const bodyweightKg = normalized.some((e) => e.isBodyweight) && input.bodyweightFor
    ? await input.bodyweightFor({ user_id: input.user_id, date: input.date })
    : null;

  const rows: PersistExerciseInput[] = [];
  const cards: WorkoutCardExercise[] = [];

  for (const [i, { ex, norm, isBodyweight }] of normalized.entries()) {
    const sets: (WorkoutCardSet & { order: number })[] = ex.mentioned_sets.map((s, j) => {
      const conv = toKilograms(s.weight_kg, s.weight_unit, s.is_inferred);
      const drops = s.drops?.length
        ? s.drops.map((d) => toKilograms(d.weight_kg, s.weight_unit, s.is_inferred))
        : null;
      return {
        order: j,
        weight_kg: conv.weight_kg,
        reps: s.reps,
        set_type: s.set_type,
        is_inferred: conv.is_inferred,
        bodyweight_kg: isBodyweight ? bodyweightKg : null,
        tags: normalizeSetTags(s.tags, Boolean(s.drops?.length)),
        drops: drops?.map((d, k) => ({ weight_kg: d.weight_kg, reps: s.drops![k]!.reps ?? null })) ?? null,
      };
    });

    const exerciseVolume = computeVolume(sets);
    const cardSets = sets.map((s) => ({
      weight_kg: s.weight_kg,
      reps: s.reps,
      set_type: s.set_type,
      is_inferred: s.is_inferred,
      bodyweight_kg: s.bodyweight_kg,
      tags: s.tags,
      drops: s.drops,
    }));
    cards.push({
      raw_name: ex.raw_name, // 展示按用户原话，不换成别名归一后的名字
      exercise_id: norm.exercise_id,
      name_zh: norm.name_zh,
      region_fallback: norm.region_fallback,
      name_confidence: ex.name_confidence,
      is_bodyweight: isBodyweight,
      sets: cardSets,
      volume_kg: exerciseVolume.total_kg,
      working_sets: exerciseVolume.working_sets,
    });

    rows.push({
      order: i,
      raw_name: ex.raw_name,
      exercise_id: norm.exercise_id,
      name_confidence: ex.name_confidence,
      region_fallback: norm.region_fallback,
      is_bodyweight: isBodyweight,
      sets,
    });
  }

  const { status, missing_fields } = computeStatus(
    cards.map((c) => ({ is_bodyweight: c.is_bodyweight === true, sets: c.sets })),
  );
  return { rows, cards, status, missing_fields };
}

/**
 * 录入主图 —— 一句话进来，走到落库与卡片。
 *
 * 三个出口（拒答 / 非目标用户 / 闲聊）+ 录入链路；
 * 评估走独立子图，只在本图的两个位置接一次：纯评估、混合意图落库之后。
 */
export function buildTurnGraph(deps: TurnDeps) {
  const now = deps.now ?? (() => new Date());

  return (
    new StateGraph(TurnState)
      // ── 规则闸：确定性，先于任何 LLM 调用 ──
      .addNode('preflight_guard', (state) => {
        const hit = checkGuard(state.message);
        if (hit) return { guard_verdict: hit.verdict };
        return { guard_verdict: 'pass' as const };
      })

      .addNode('classify_intent', async (state) => {
        // 上一轮问了频率 / 天数，这一轮就是答案 —— 不重新分类
        if (planFollowup(state.message, state.history)) return { intent: 'plan' as const };
        // 追加说法先走规则：模型容易把「补充」判成 edit
        if (
          !EDIT_RE.test(state.message) &&
          (APPEND_RE.test(state.message) || SET_FRAGMENT_RE.test(state.message))
        ) {
          return { intent: 'append' as const };
        }
        const out = await deps.llm.structured({
          system: INTENT_SYSTEM,
          input: state.message,
          schema: IntentResultSchema,
          name: 'intent',
        });
        // 合法边界已由规则闸处理；模型再判 boundary 一律当知识问题，不终止回答
        const intent = out.intent === 'boundary' ? 'knowledge' : out.intent;
        return { intent };
      })

      .addNode('extract_record', async (state) => {
        const extracted = await deps.llm.structured({
          system: EXTRACTION_SYSTEM,
          input: state.message,
          schema: ExtractionSchema,
          name: 'extraction',
        });
        return { extracted };
      })

      .addNode('persist_record', async (state) => {
        const extracted = state.extracted;
        // 饮食只手握契约：不落库
        if (!extracted || extracted.kind === 'meal') return {};
        // 🔴 没有动作就不是训练记录 —— 不写库，走追问
        if (extracted.exercises.length === 0) return { empty_extraction: true };

        const bound = bindPendingDate({
          dayHint: extracted.day_hint,
          extractedSplit: extracted.split_label,
          pending: state.pending_context,
          now: now(),
        });
        const date = bound.date;
        const splitLabel = bound.split_label;

        const prepared = await prepareWorkout({
          user_id: state.user_id,
          extracted,
          date,
          bodyweightFor: deps.bodyweightFor,
        });

        const { session_id } = await deps.persistWorkout({
          user_id: state.user_id,
          date,
          split_label: splitLabel,
          status: prepared.status,
          missing_fields: prepared.missing_fields,
          notes: extracted.note,
          exercises: prepared.rows,
        });

        return {
          record_ref: { type: 'workout' as const, id: session_id },
          record_status: prepared.status,
          missing_fields: prepared.missing_fields,
          session_date: date,
          session_split_label: splitLabel,
          card_exercises: prepared.cards,
        };
      })

      // ── 追加：补充刚刚 / 今天的训练（不新开一条） ──
      .addNode('append_record', async (state) => {
        let extracted: Workout;
        try {
          const out = await deps.llm.structured({
            system: EXTRACTION_SYSTEM,
            input: state.message,
            schema: ExtractionSchema,
            name: 'extraction',
          });
          if (out.kind === 'workout') extracted = out;
          else return { card: { kind: 'chat' as const, reply: '饮食不支持追加，重新说一次这顿吃了什么就行。' } };
        } catch (e) {
          // 「第3组10个」这种短句可能让结构化输出为空 —— 不把 500 抛给用户，改成追问
          rethrowIfLlmConfig(e);
          return {
            card: {
              kind: 'chat' as const,
              reply: '要在刚才那条训练里补哪个动作、几组几次？比如「补充蝴蝶机夹胸 40kg 4组12次」。',
            },
          };
        }
        if (extracted.exercises.length === 0) {
          return {
            card: {
              kind: 'chat' as const,
              reply: '要在刚才那条训练里补哪个动作、几组几次？比如「补充蝴蝶机夹胸 40kg 4组12次」。',
            },
          };
        }
        if (!deps.appendWorkout) {
          return { card: { kind: 'chat' as const, reply: '追加记录暂时用不了，稍后再试。' } };
        }

        const bound = bindPendingDate({
          dayHint: extracted.day_hint,
          extractedSplit: extracted.split_label,
          pending: state.pending_context,
          now: now(),
        });
        const prepared = await prepareWorkout({
          user_id: state.user_id,
          extracted,
          date: bound.date,
          bodyweightFor: deps.bodyweightFor,
        });
        const { session_id, card } = await deps.appendWorkout({
          user_id: state.user_id,
          date: bound.date,
          split_label: bound.split_label,
          note: extracted.note,
          status: prepared.status,
          missing_fields: prepared.missing_fields,
          exercises: prepared.rows,
        });

        return {
          record_ref: { type: 'workout' as const, id: session_id },
          record_status: card.status,
          missing_fields: card.missing_fields,
          session_date: card.date,
          session_split_label: card.split_label,
          card_exercises: card.exercises,
          card,
          notices: composeNotice(card.exercises, card.missing_fields),
        };
      })

      // ── 工具节点：记体重 ──
      .addNode('record_weight', async (state) => {
        const out = await deps.llm.structured({
          system: WEIGHT_SYSTEM,
          input: state.message,
          schema: WeightResultSchema,
          name: 'weight',
        });

        if (out.weight_kg === null) {
          return {
            card: {
              kind: 'chat' as const,
              reply: '这句里没听到体重数字 —— 可以说「今天体重 72kg」。',
            },
          };
        }
        // 20–300kg 之外不像体重：不落库，也不替用户换算
        if (out.weight_kg < 20 || out.weight_kg > 300) {
          return {
            card: {
              kind: 'chat' as const,
              reply: '这个数字不太像体重，确认一下单位（kg）再记。',
            },
          };
        }
        if (!deps.recordWeight) {
          return { card: { kind: 'chat' as const, reply: '体重记录暂时用不了，稍后再试。' } };
        }

        const date = resolveDate(out.day_hint, now());
        await deps.recordWeight({ user_id: state.user_id, date, weight_kg: out.weight_kg });
        return {
          weight_kg: out.weight_kg,
          weight_date: date,
          card: { kind: 'weight' as const, date, weight_kg: out.weight_kg },
        };
      })

      // ── 工具节点：修改已有记录 ──
      .addNode('apply_edit', async (state) => {
        if (!deps.applyEdit) {
          return { card: { kind: 'chat' as const, reply: '修改记录暂时用不了，稍后再试。' } };
        }
        const request = await deps.llm.structured({
          system: EDIT_SYSTEM,
          input: state.message,
          schema: EditRequestSchema,
          name: 'edit',
        });
        const { changes } = request;
        if (
          changes.day_hint === null &&
          changes.exercise_name === null &&
          changes.weight_kg === null &&
          changes.reps === null
        ) {
          return {
            card: {
              kind: 'chat' as const,
              reply: '没听出要改什么 —— 可以说「把今天的卧推重量改成 80kg」。',
            },
          };
        }
        const card = await deps.applyEdit({ user_id: state.user_id, request, now: now() });
        return { card };
      })

      // ── 工具节点：查已有记录（只读） ──
      .addNode('answer_query', async (state) => {
        if (!deps.answerQuery) {
          return { card: { kind: 'chat' as const, reply: '查记录暂时用不了，稍后再试。' } };
        }
        const request = await deps.llm.structured({
          system: QUERY_SYSTEM,
          input: state.message,
          schema: QueryRequestSchema,
          name: 'query',
        });
        const card = await deps.answerQuery({ user_id: state.user_id, request, now: now() });
        return { card };
      })

      .addNode('compose_card', async (state) => {
        const extracted = state.extracted;

        if (state.empty_extraction) {
          return { card: { kind: 'chat' as const, reply: EMPTY_EXTRACTION_REPLY }, notices: [] };
        }

        if (extracted?.kind === 'meal') {
          return {
            card: {
              kind: 'meal' as const,
              meal_type: extracted.meal_type,
              items: extracted.items,
            },
            notices: [],
          };
        }

        const ref = state.record_ref;
        if (!ref || ref.type !== 'workout') return {};

        const date = state.session_date ?? resolveDate(extracted?.day_hint ?? null, now());
        const split_label = state.session_split_label ?? extracted?.split_label ?? null;

        // 数据钩子：算好的容量环比判定。措辞在展示层拼，这里只给数
        const hook = deps.computeHook
          ? await deps.computeHook({
              user_id: state.user_id,
              session_id: ref.id,
              session_date: date,
              split_label,
              exercises: state.card_exercises,
            })
          : null;

        const summary = computeVolume(state.card_exercises.flatMap((e) => e.sets));
        const card: WorkoutCard = {
          kind: 'workout',
          session_id: ref.id,
          date,
          split_label,
          status: state.record_status ?? 'incomplete',
          missing_fields: state.missing_fields,
          exercises: state.card_exercises,
          volume_kg: summary.total_kg,
          working_sets: summary.working_sets,
          note: extracted?.note ?? null,
          hook,
        };
        return { card, notices: composeNotice(state.card_exercises, state.missing_fields) };
      })

      .addNode('assess_node', async (state) => {
        if (!deps.assess) {
          return {
            assessment: null,
            assessment_lookup: null,
            notices: [...state.notices, '评估暂时没生成出来，稍后再试'],
          };
        }
        // 混合意图评估的是本轮刚落库的那条；纯评估评估最近一次（v1 不解析「上周那次」）
        const related =
          state.intent === 'mixed' && state.record_ref?.type === 'workout' ? state.record_ref.id : null;
        try {
          const out = await deps.assess({ user_id: state.user_id, related_record_id: related, trigger: 'explicit' });
          return {
            assessment: out.card,
            assessment_lookup: { status: out.lookup_status, missing: out.missing },
            notices: [...state.notices, ...out.notices],
          };
        } catch (e) {
          // 🔴 录入可用性 > 评估可用性：评估挂了也要把卡片还回去
          //    —— 但 Key 本身有问题要让人去改设置，不能伪装成「评估没生成」
          rethrowIfLlmConfig(e);
          return {
            assessment: null,
            assessment_lookup: null,
            notices: [...state.notices, '评估暂时没生成出来，稍后再试'],
          };
        }
      })

      .addNode('chat_node', async (state) => {
        const reply = await deps.llm.generate({
          system: CHAT_SYSTEM,
          input: buildChatInput(state.message, state.history),
        });
        return { card: { kind: 'chat' as const, reply } };
      })

      .addNode('knowledge_node', async (state) => {
        if (!deps.answerKnowledge) {
          return {
            card: {
              kind: 'chat' as const,
              reply: '知识问答暂时用不了 —— 可以先把问题说得具体一点，我再试试。',
            },
          };
        }
        try {
          const card = await deps.answerKnowledge({
            user_id: state.user_id,
            query: buildKnowledgeQuery(state.message, state.history),
            history: state.history,
          });
          return { card };
        } catch (e) {
          rethrowIfLlmConfig(e);
          return {
            card: {
              kind: 'chat' as const,
              reply: '这次没连上知识库，稍后再问一次。',
            },
          };
        }
      })

      .addNode('plan_node', async (state) => {
        if (!deps.answerPlan) {
          return { card: { kind: 'chat' as const, reply: '训练计划暂时用不了，稍后再试。' } };
        }
        try {
          const card = await deps.answerPlan({
            user_id: state.user_id,
            message: state.message,
            history: state.history,
            frequency: state.profile_training_frequency,
            goal: state.profile_goal,
            band: state.training_years_band,
          });
          return { card };
        } catch (e) {
          rethrowIfLlmConfig(e);
          return { card: { kind: 'chat' as const, reply: '这次计划没排出来，再说一次试试。' } };
        }
      })

      .addNode('reject_node', (state) => {
        // 措辞取自规则表，不重跑 LLM —— 红线内容不允许被即兴改写
        const hit = checkGuard(state.message);
        const reason = hit && hit.reason !== 'non_target' ? hit.reason : 'off_topic';
        return { card: { kind: 'refusal' as const, reply: refusalReply(reason), reason } };
      })

      .addNode('boundary_node', () => ({
        card: { kind: 'boundary' as const, reply: boundaryReply() },
      }))

      .addEdge(START, 'preflight_guard')
      .addConditionalEdges('preflight_guard', (state) => {
        if (state.guard_verdict === 'pass') return 'classify_intent';
        if (state.guard_verdict === 'non_target_user') return 'boundary_node';
        return 'reject_node';
      })
      .addConditionalEdges('classify_intent', (state) => {
        if (state.intent === 'append') return 'append_record';
        if (state.intent === 'record' || state.intent === 'mixed') return 'extract_record';
        if (state.intent === 'edit') return 'apply_edit';
        if (state.intent === 'query') return 'answer_query';
        if (state.intent === 'assess') return 'assess_node';
        if (state.intent === 'weight') return 'record_weight';
        if (state.intent === 'plan') return 'plan_node';
        if (state.intent === 'knowledge') return 'knowledge_node';
        if (state.intent === 'chat') return 'chat_node';
        if (state.intent === 'boundary') return 'boundary_node';
        if (state.intent === 'reject') return 'reject_node';
        return END;
      })
      .addEdge('extract_record', 'persist_record')
      .addEdge('persist_record', 'compose_card')
      .addEdge('append_record', END)
      // 混合意图：先给录入卡片，再评估本轮刚落库的那条（空抽取不评估）
      .addConditionalEdges('compose_card', (state) =>
        state.intent === 'mixed' && state.record_ref?.type === 'workout' ? 'assess_node' : END,
      )
      .addEdge('record_weight', END)
      .addEdge('apply_edit', END)
      .addEdge('answer_query', END)
      .addEdge('plan_node', END)
      .addEdge('knowledge_node', END)
      .addEdge('assess_node', END)
      .addEdge('chat_node', END)
      .addEdge('reject_node', END)
      .addEdge('boundary_node', END)
      .compile()
  );
}

export type TurnGraph = ReturnType<typeof buildTurnGraph>;