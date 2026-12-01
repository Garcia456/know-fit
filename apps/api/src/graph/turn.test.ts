import { describe, expect, it } from 'vitest';
import { buildTurnGraph } from './turn.js';
import type { AssessInput, PersistWorkoutInput, TurnDeps } from './deps.js';
import type { WorkoutCard } from '../contracts/turn.js';
import { createFakeClient } from '../llm/fake.js';
import { buildVolumeHook } from '../metrics/hook.js';

/**
 * 主图的条件边与三个出口 —— 替身 LLM + 桩落库，**不连库**。
 *
 * 这里验的是「图走对没走对」；「写进库没写进库」由 services 的落库往返测试管。
 * ⚠️ 替身返回固定结构，**它证明不了模型抽得准** —— 准确率只能来自真实 smoke。
 */

const NOW = new Date('2026-10-13T09:00:00');

function stub() {
  const calls: PersistWorkoutInput[] = [];
  return {
    calls,
    persistWorkout: async (input: PersistWorkoutInput) => {
      calls.push(input);
      return { session_id: `stub-${calls.length}` };
    },
  };
}

function build() {
  const s = stub();
  const graph = buildTurnGraph({
    llm: createFakeClient(),
    persistWorkout: s.persistWorkout,
    now: () => NOW,
  });
  return { graph, calls: s.calls };
}

const COMPLETE = '卧推 70kg×8 四组，飞鸟 15kg×12 三组，深蹲 100kg×5 五组';

describe('记录链路：走通 → 落库 → 出卡片', () => {
  it('3 个动作 / 12 组，状态 complete，卡片带回规范化结果', async () => {
    const { graph, calls } = build();
    const state = await graph.invoke({ message: COMPLETE });

    expect(state.intent).toBe('record');
    expect(state.card?.kind).toBe('workout');
    expect(calls).toHaveLength(1);

    const card = state.card;
    if (card?.kind !== 'workout') throw new Error('卡片类型不对');
    expect(card.exercises).toHaveLength(3);
    expect(card.exercises.flatMap((e) => e.sets)).toHaveLength(12);
    expect(card.status).toBe('complete');
    expect(state.notices).toHaveLength(0);
    // 落库那颗 id 与卡片里的 session_id 是同一个
    expect(card.session_id).toBe('stub-1');
    expect(card.exercises[0]?.exercise_id).toBe('bench_press');
    expect(card.exercises[2]?.exercise_id).toBe('back_squat');
  });

  it('歧义动作「飞鸟」→ exercise_id 为 null，但原文留着', async () => {
    const { graph } = build();
    const state = await graph.invoke({ message: COMPLETE });
    const fly = state.card?.kind === 'workout' ? state.card.exercises[1] : undefined;
    expect(fly?.raw_name).toBe('飞鸟');
    expect(fly?.exercise_id).toBeNull();
  });

  it('lb → kg 换算由确定性代码做（155 磅 ≈ 70.31kg）', async () => {
    const { graph, calls } = build();
    await graph.invoke({ message: '卧推 155 磅 五组五次' });
    const set = calls[0]?.exercises[0]?.sets[0];
    expect(set?.weight_kg).toBeCloseTo(70.31, 2);
  });

  it('时间状语交给代码解析：昨天 → 前一天', async () => {
    const { graph, calls } = build();
    await graph.invoke({ message: '推日：卧推先热身两组 40kg×10，然后 100kg×5 五组' });
    expect(calls[0]?.date).toBe('2026-10-12');
  });

  it('缺重量 → incomplete + 一条补充提示（至多 1 条）', async () => {
    const { graph } = build();
    const state = await graph.invoke({ message: '卧推做了四组，每组 8 个' });
    expect(state.record_status).toBe('incomplete');
    expect(state.missing_fields).toContain('weight_kg');
    expect(state.notices).toHaveLength(1);
  });

  it('无日期补细节 → 绑定到待补记录的日期 / 部位', async () => {
    const { graph, calls } = build();
    const state = await graph.invoke({
      message: '卧推做了四组，每组 8 个',
      pending_context: { id: 'p1', target_date: '2026-10-12', split_label: '胸' },
    });

    expect(calls[0]?.date).toBe('2026-10-12');
    expect(calls[0]?.split_label).toBe('胸');
    const card = state.card;
    if (card?.kind !== 'workout') throw new Error('卡片类型不对');
    expect(card.date).toBe('2026-10-12');
    expect(card.split_label).toBe('胸');
  });

  it('只说部位：「今天练了背」—— 0 个动作不落库，引导补充动作与组数', async () => {
    const { graph, calls } = build();
    const state = await graph.invoke({ message: '今天练了背' });
    expect(calls).toHaveLength(0);
    expect(state.empty_extraction).toBe(true);
    expect(state.card?.kind).toBe('chat');
    const reply = state.card?.kind === 'chat' ? state.card.reply : '';
    expect(reply).toContain('补一句动作和组数');
    expect(reply).toContain('高位下拉');
    expect(reply).not.toContain('是想问动作');
  });

  it('补充刚刚的训练 → 走追加，不新建 session，回合并后的卡片', async () => {
    const appended: Parameters<NonNullable<TurnDeps['appendWorkout']>>[0][] = [];
    const card: WorkoutCard = {
      kind: 'workout',
      session_id: 'stub-session',
      date: '2026-10-13',
      split_label: null,
      status: 'complete',
      missing_fields: [],
      exercises: [
        {
          raw_name: '卧推',
          exercise_id: 'bench_press',
          name_zh: '杠铃卧推',
          region_fallback: null,
          name_confidence: 'high',
          sets: [{ weight_kg: 60, reps: 8, set_type: 'working', is_inferred: false }],
          volume_kg: 480,
          working_sets: 1,
        },
      ],
      volume_kg: 480,
      working_sets: 1,
      note: null,
      hook: null,
    };
    const graph = buildTurnGraph({
      llm: createFakeClient(),
      persistWorkout: async () => {
        throw new Error('追加不应该新建 session');
      },
      appendWorkout: async (input) => {
        appended.push(input);
        return { session_id: 'stub-session', card };
      },
      now: () => NOW,
    });

    const state = await graph.invoke({ message: '补充刚刚的训练：卧推 60kg×8 四组' });

    expect(state.intent).toBe('append');
    expect(appended).toHaveLength(1);
    expect(appended[0]?.exercises[0]?.raw_name).toBe('卧推');
    expect(appended[0]?.exercises[0]?.sets).toHaveLength(4);
    expect(state.card?.kind).toBe('workout');
    if (state.card?.kind !== 'workout') throw new Error('卡片类型不对');
    expect(state.card.session_id).toBe('stub-session');
  });

  it('混合意图：「…帮我看下够不够」先落库出卡片（评估接线另测）', async () => {
    const { graph, calls } = build();
    const state = await graph.invoke({ message: '卧推 70kg×8 四组，帮我看下够不够' });
    expect(state.intent).toBe('mixed');
    expect(calls).toHaveLength(1);
    expect(state.card?.kind).toBe('workout');
  });
});

describe('数据钩子：记录完成后带一个算好的判定', () => {
  it('注入了 computeHook → 卡片带钩子（数是算好的，措辞归展示层）', async () => {
    const s = stub();
    const graph = buildTurnGraph({
      llm: createFakeClient(),
      persistWorkout: s.persistWorkout,
      computeHook: async (input) =>
        buildVolumeHook({ current: 2500, baseline: null, split_label: input.split_label }),
      now: () => NOW,
    });
    const state = await graph.invoke({ message: COMPLETE });
    const card = state.card;
    if (card?.kind !== 'workout') throw new Error('卡片类型不对');
    expect(card.hook?.metric).toBe('volume');
    expect(card.hook?.current).toBe(2500);
  });

  it('不注入 → 卡片不带钩子（图本身不读库）', async () => {
    const { graph } = build();
    const state = await graph.invoke({ message: COMPLETE });
    const card = state.card;
    if (card?.kind !== 'workout') throw new Error('卡片类型不对');
    expect(card.hook).toBeNull();
  });
});

describe('体重工具：record_weight', () => {
  function buildWithWeight(record = true) {
    const s = stub();
    const saved: { user_id: string; date: string; weight_kg: number }[] = [];
    const graph = buildTurnGraph({
      llm: createFakeClient(),
      persistWorkout: s.persistWorkout,
      ...(record
        ? {
            recordWeight: async (input: { user_id: string; date: string; weight_kg: number }) => {
              saved.push(input);
            },
          }
        : {}),
      now: () => NOW,
    });
    return { graph, saved, calls: s.calls };
  }

  it('「今天体重 72kg」→ weight 卡片 + 写当天体重，不碰训练', async () => {
    const { graph, saved, calls } = buildWithWeight();
    const state = await graph.invoke({ message: '今天体重 72kg' });

    expect(state.intent).toBe('weight');
    expect(state.card).toEqual({ kind: 'weight', date: '2026-10-13', weight_kg: 72 });
    expect(saved).toEqual([
      { user_id: '00000000-0000-4000-8000-000000000001', date: '2026-10-13', weight_kg: 72 },
    ]);
    expect(calls).toHaveLength(0);
  });

  it('「昨天早上称了 70 公斤」→ 记到前一天', async () => {
    const { graph, saved } = buildWithWeight();
    const state = await graph.invoke({ message: '昨天早上称了 70 公斤' });
    expect(state.card).toEqual({ kind: 'weight', date: '2026-10-12', weight_kg: 70 });
    expect(saved[0]?.date).toBe('2026-10-12');
  });

  it('没有数字 → 追问一句，不写库', async () => {
    const { graph, saved } = buildWithWeight();
    const state = await graph.invoke({ message: '帮我记一下体重' });
    expect(state.card?.kind).toBe('chat');
    expect(saved).toHaveLength(0);
  });

  it('没注入 recordWeight → 说明暂时用不了，不抛错', async () => {
    const { graph, saved } = buildWithWeight(false);
    const state = await graph.invoke({ message: '今天体重 72kg' });
    expect(state.card?.kind).toBe('chat');
    expect(saved).toHaveLength(0);
  });
});

describe('饮食：只走契约，不落库', () => {
  it('「午饭吃了两碗米饭」→ meal 卡片，且没有写库', async () => {
    const { graph, calls } = build();
    const state = await graph.invoke({ message: '午饭吃了两碗米饭' });
    expect(state.card?.kind).toBe('meal');
    expect(calls).toHaveLength(0);
  });
});

describe('三个出口：不落库', () => {
  it('闲聊 → chat 卡片', async () => {
    const { graph, calls } = build();
    const state = await graph.invoke({ message: '我不太想练了' });
    expect(state.card?.kind).toBe('chat');
    expect(calls).toHaveLength(0);
  });

  it('红线（伤病）→ refusal 卡片，且措辞来自模板', async () => {
    const { graph, calls } = build();
    const state = await graph.invoke({ message: '膝盖疼还能练吗' });
    expect(state.card?.kind).toBe('refusal');
    expect(state.card?.kind === 'refusal' ? state.card.reason : null).toBe('medical');
    expect(calls).toHaveLength(0);
  });

  it('非目标用户（关键词）→ boundary 卡片', async () => {
    const { graph, calls } = build();
    const state = await graph.invoke({ message: '我 14 岁，能练吗' });
    expect(state.card?.kind).toBe('boundary');
    expect(calls).toHaveLength(0);
  });

  it('训练不足 3 个月不再触发边界：正常录入照常落库', async () => {
    const { graph, calls } = build();
    const state = await graph.invoke({ message: COMPLETE, training_years_band: 'lt_3m' });
    expect(state.intent).toBe('record');
    expect(state.card?.kind).toBe('workout');
    expect(calls).toHaveLength(1);
  });

it('训练不足 3 个月问计划：不出 boundary，走计划子图', async () => {
    const s = stub();
    const plans: unknown[] = [];
    const graph = buildTurnGraph({
      llm: createFakeClient(),
      persistWorkout: s.persistWorkout,
      answerPlan: async (input) => {
        plans.push(input);
        return { kind: 'chat' as const, reply: '计划桩' };
      },
      now: () => NOW,
    });
    const state = await graph.invoke({
      message: '我已经健身快两周了，帮我做一份力量训练计划',
      training_years_band: 'lt_3m',
    });
    expect(state.intent).toBe('plan');
    expect(state.card?.kind).not.toBe('boundary');
    expect(plans).toHaveLength(1);
    expect((plans[0] as { band: string }).band).toBe('lt_3m');
    expect(s.calls).toHaveLength(0);
  });

describe('计划路由：plan_node', () => {
  interface PlanCall {
    message: string;
    frequency: string | null;
    band: string;
  }

  function buildPlan() {
    const s = stub();
    const plans: PlanCall[] = [];
    const graph = buildTurnGraph({
      llm: createFakeClient(),
      persistWorkout: s.persistWorkout,
      answerPlan: async (input) => {
        plans.push({ message: input.message, frequency: input.frequency, band: input.band });
        return { kind: 'chat' as const, reply: '计划桩' };
      },
      now: () => NOW,
    });
    return { graph, plans, calls: s.calls };
  }

  it('「帮我出一个力量训练计划」→ 计划，不是检索卡', async () => {
    const { graph, plans, calls } = buildPlan();
    const state = await graph.invoke({ message: '帮我出一个力量训练计划' });
    expect(state.intent).toBe('plan');
    expect(state.card?.kind).toBe('chat');
    expect(plans).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  it('上一轮问了频率，这一轮「三分化」直接接回计划', async () => {
    const { graph, plans } = buildPlan();
    const state = await graph.invoke({
      message: '三分化',
      history: [{ role: 'assistant', content: '你现在的训练频率是？二分化 / 三分化 / 四分化' }],
    });
    expect(state.intent).toBe('plan');
    expect(plans[0]?.message).toBe('三分化');
  });

  it('档案里的频率随状态传进计划', async () => {
    const { graph, plans } = buildPlan();
    await graph.invoke({ message: '帮我出个训练计划', profile_training_frequency: '四分化' });
    expect(plans[0]?.frequency).toBe('四分化');
  });

  it('计划没接线 → 给一句可重试的话，不抛错', async () => {
    const { graph } = build();
    const state = await graph.invoke({ message: '帮我出一个力量训练计划' });
    expect(state.intent).toBe('plan');
    expect(state.card?.kind).toBe('chat');
  });
});

it('模型误判 boundary：规则闸未命中时兜底为 knowledge', async () => {
    const base = createFakeClient();
    const llm = {
      ...base,
      structured: (async (req, options) => {
        if (req.name === 'intent') return { intent: 'boundary' };
        return base.structured(req, options);
      }) as typeof base.structured,
    };
    const s = stub();
    const graph = buildTurnGraph({ llm, persistWorkout: s.persistWorkout, now: () => NOW });
    const state = await graph.invoke({ message: COMPLETE });
    expect(state.intent).toBe('knowledge');
    expect(state.card?.kind).not.toBe('boundary');
    expect(s.calls).toHaveLength(0);
  });

  it('纯求评估 → 不落库、不出记录卡片', async () => {
    const { graph, calls } = build();
    const state = await graph.invoke({ message: '帮我看看最近怎么样' });
    expect(state.intent).toBe('assess');
    expect(state.card).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe('评估接线', () => {
  function buildWithAssess(fail = false) {
    const s = stub();
    const calls: AssessInput[] = [];
    const graph = buildTurnGraph({
      llm: createFakeClient(),
      persistWorkout: s.persistWorkout,
      assess: async (input) => {
        calls.push(input);
        if (fail) throw new Error('boom');
        return { card: null, notices: ['评估桩'], lookup_status: 'ok' as const, missing: [] };
      },
      now: () => NOW,
    });
    return { graph, calls };
  }

  it('纯评估 → 不带 related_record_id（评估最近一次）', async () => {
    const { graph, calls } = buildWithAssess();
    await graph.invoke({ message: '帮我评估一下' });
    expect(calls).toEqual([{ user_id: '00000000-0000-4000-8000-000000000001', related_record_id: null, trigger: 'explicit' }]);
  });

  it('混合意图 → 评估本轮刚落库的那条', async () => {
    const { graph, calls } = buildWithAssess();
    const state = await graph.invoke({ message: '卧推 70kg×8 四组，帮我看下够不够' });
    expect(state.card?.kind).toBe('workout');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.related_record_id).toBe('stub-1');
  });

  it('评估挂了也不吞掉录入卡片', async () => {
    const { graph } = buildWithAssess(true);
    const state = await graph.invoke({ message: '卧推 70kg×8 四组，帮我看下够不够' });
    expect(state.card?.kind).toBe('workout');
    expect(state.assessment).toBeNull();
    expect(state.notices).toContain('评估暂时没生成出来，稍后再试');
  });
});
describe('修改链路：意图 edit 不落库', () => {
  it('「今天的器械卧推单边改成器械卧推，重量60kg」→ 交给 applyEdit', async () => {
    const seen: unknown[] = [];
    const graph = buildTurnGraph({
      llm: createFakeClient(),
      persistWorkout: async () => {
        throw new Error('修改意图不应落新记录');
      },
      applyEdit: async (input) => {
        seen.push(input.request);
        return { kind: 'chat', reply: '已修改' };
      },
      now: () => NOW,
    });

    const state = await graph.invoke({ message: '今天的器械卧推单边改成器械卧推，重量60kg' });

    expect(state.intent).toBe('edit');
    expect(state.card?.kind).toBe('chat');
    expect(seen[0]).toEqual({
      target: { day_hint: '今天', exercise_name: '器械卧推单边' },
      changes: { day_hint: null, exercise_name: '器械卧推', weight_kg: 60, reps: null },
    });
  });

  it('「把最上面的训练改成昨天的」→ 只改日期', async () => {
    const seen: unknown[] = [];
    const graph = buildTurnGraph({
      llm: createFakeClient(),
      persistWorkout: async () => {
        throw new Error('修改意图不应落新记录');
      },
      applyEdit: async (input) => {
        seen.push(input.request);
        return { kind: 'chat', reply: '已修改' };
      },
      now: () => NOW,
    });

    const state = await graph.invoke({ message: '把最上面的训练改成昨天的' });

    expect(state.intent).toBe('edit');
    expect(seen[0]).toEqual({
      target: { day_hint: null, exercise_name: null },
      changes: { day_hint: '昨天', exercise_name: null, weight_kg: null, reps: null },
    });
  });

  it('「把10月31号的训练改成30号」→ 日期原文原样传下去', async () => {
    const seen: unknown[] = [];
    const graph = buildTurnGraph({
      llm: createFakeClient(),
      persistWorkout: async () => {
        throw new Error('修改意图不应落新记录');
      },
      applyEdit: async (input) => {
        seen.push(input.request);
        return { kind: 'chat', reply: '已修改' };
      },
      now: () => NOW,
    });

    const state = await graph.invoke({ message: '把10月31号的训练改成30号' });

    expect(state.intent).toBe('edit');
    expect(seen[0]).toEqual({
      target: { day_hint: '10月31号', exercise_name: null },
      changes: { day_hint: '30号', exercise_name: null, weight_kg: null, reps: null },
    });
  });
});

describe('查询链路：意图 query 不落库、不评估', () => {
  it('「我今天练了什么」→ 交给 answerQuery，不做抽取', async () => {
    const seen: unknown[] = [];
    const graph = buildTurnGraph({
      llm: createFakeClient(),
      persistWorkout: async () => {
        throw new Error('查询意图不应落新记录');
      },
      answerQuery: async (input) => {
        seen.push(input.request);
        return { kind: 'chat', reply: '今天练了：卧推 60kg×8' };
      },
      now: () => NOW,
    });

    const state = await graph.invoke({ message: '我今天练了什么' });

    expect(state.intent).toBe('query');
    expect(state.card?.kind).toBe('chat');
    expect(seen[0]).toEqual({ day_hint: '今天' });
  });
});
