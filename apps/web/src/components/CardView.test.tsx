import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { AssessmentCard, CorrectionCard, TurnCard } from '../api/types';
import { AssessmentCardView } from './AssessmentCardView';
import { CardView } from './CardView';
import { LowDataCard } from './LowDataCard';

afterEach(cleanup);

const hook = {
  metric: 'volume' as const,
  scope: { split_label: '背日' },
  current: 3600,
  baseline: null as number | null,
  delta_pct: null as number | null,
  baseline_kind: 'prev_same_split' as const,
};

const workout: TurnCard = {
  kind: 'workout',
  session_id: 's-1',
  date: '2026-10-26',
  split_label: '背日',
  status: 'incomplete',
  missing_fields: ['reps'],
  exercises: [
    {
      raw_name: '引体向上',
      exercise_id: null,
      name_zh: '引体向上',
      region_fallback: null,
      name_confidence: 'high',
      sets: [{ weight_kg: 0, reps: null, set_type: 'working', is_inferred: true }],
      volume_kg: 0,
      working_sets: 1,
    },
  ],
  volume_kg: 0,
  working_sets: 1,
  note: null,
  hook,
};

describe('训练 / 饮食 / 闲聊 / 拒答卡片', () => {
  it('workout：信息不全、缺什么、合计与数据钩子', () => {
    render(
      <CardView card={workout} onAssess={() => undefined} onComplete={() => undefined} />,
    );
    expect(screen.getByText('训练已记录')).toBeDefined();
    expect(screen.getByText('待补全')).toBeDefined();
    expect(screen.getByText(/还缺：次数/)).toBeDefined();
    expect(screen.getByText(/第一次记录这个部位，暂无对比/)).toBeDefined();
    expect(screen.queryByText(/%/)).toBeNull();
    expect(screen.getByRole('button', { name: '补充漏掉的组' })).toBeDefined();
  });

  it('workout：招式缺值不补 0，重量显示待补', () => {
    render(<CardView card={workout} />);
    expect(screen.getByText(/次数待补/)).toBeDefined();
    expect(screen.getByText('0 kg')).toBeDefined();
  });

  it('meal：统计行全是破折号，不编热量', () => {
    render(
      <CardView
        card={{
          kind: 'meal',
          meal_type: 'lunch',
          items: [
            {
              raw_desc: '一碗米饭',
              qty: 1,
              unit: '碗',
              qty_confidence: 'high',
              estimation_basis: '常见碗型',
            },
          ],
        }}
      />,
    );
    expect(screen.getByText('午餐已记下')).toBeDefined();
    expect(screen.getByText('份量按估算')).toBeDefined();
    expect(screen.getByText(/仅展示，未入库/)).toBeDefined();
    // 不估算就不摆一排「—」占位：界面只出现此刻有用的信息
    expect(screen.queryByText('kcal 合计')).toBeNull();
    expect(screen.queryByText('蛋白')).toBeNull();
    expect(screen.queryByText(/\d+\s*kcal/)).toBeNull();
  });

  it('chat / refusal / boundary 原样显示后端文案', () => {
    const { unmount } = render(<CardView card={{ kind: 'chat', reply: '今天休息也很好。' }} />);
    expect(screen.getByText('今天休息也很好。')).toBeDefined();
    unmount();

    render(<CardView card={{ kind: 'refusal', reply: '这条超出范围。', reason: 'medical' }} />);
    expect(screen.getByText('这条超出范围。')).toBeDefined();
    expect(screen.getByLabelText('拒答')).toBeDefined();
    expect(screen.getByText(/不会记进训练记录/)).toBeDefined();
  });

  it('boundary 有独立出口样式', () => {
    render(<CardView card={{ kind: 'boundary', reply: '建议先咨询专业人士。' }} />);
    expect(screen.getByLabelText('使用范围提示')).toBeDefined();
  });

  it('correction：旧值划线、新值与重算合计', () => {
    const card: CorrectionCard = {
      kind: 'correction',
      session_id: 's-1',
      date: '2026-10-26',
      split_label: '推日',
      exercise_index: 0,
      old_weight_kg: 70,
      new_weight_kg: 75,
      corrected_sets: 4,
      exercises: [
        {
          raw_name: '卧推',
          exercise_id: null,
          name_zh: '卧推',
          region_fallback: null,
          name_confidence: 'high',
          sets: [
            { weight_kg: 75, reps: 8, set_type: 'working', is_inferred: false },
            { weight_kg: 75, reps: 8, set_type: 'working', is_inferred: false },
            { weight_kg: 75, reps: 8, set_type: 'working', is_inferred: false },
            { weight_kg: 75, reps: 8, set_type: 'working', is_inferred: false },
          ],
          volume_kg: 2400,
          working_sets: 4,
        },
      ],
      volume_kg: 2400,
      working_sets: 4,
    };
    render(<CardView card={card} />);
    expect(screen.getByText('已更正')).toBeDefined();
    expect(screen.getByText('容量已重算')).toBeDefined();
    expect(screen.getByText('70kg')).toBeDefined();
    expect(screen.getByText(/75kg · 8 次 · 4 组/)).toBeDefined();
    expect(screen.getByText('4 组 · 2,400 kg')).toBeDefined();
  });

  it('knowledge：不显示卡片头；无来源换成斜体 AI 提示', () => {
    render(
      <CardView
        card={{
          kind: 'knowledge',
          answer: '上斜卧推先沉肩。',
          claims: [],
          citations: [],
          has_source: false,
          no_source_notice: '知识库里没有找到可直接支撑的博主原话。',
          knowledge_disabled: false,
        }}
      />,
    );
    expect(screen.queryByText('知识回答')).toBeNull();
    expect(screen.queryByText('无来源')).toBeNull();
    const note = screen.getByText('本回答由 AI 生成，内容仅供参考，请仔细甄别。');
    expect(note.className).toContain('is-disclaimer');
  });

  it('knowledge：知识库未开启时给出开启提示', () => {
    render(
      <CardView
        card={{
          kind: 'knowledge',
          answer: '知识库还没开启 —— 到「我的 → 知识库」填入邀请码后，就能按博主原片回答。',
          claims: [],
          citations: [],
          has_source: false,
          no_source_notice: '知识库未开启',
          knowledge_disabled: true,
        }}
      />,
    );
    expect(screen.getByText(/知识库未开启 —— 到「我的 → 知识库」填入邀请码/)).toBeDefined();
  });

  it('plan：训练日表格、动作组次与来源', () => {
    render(
      <CardView
        card={{
          kind: 'plan',
          title: '三分化周计划',
          split: '三分化',
          cycle: '练 3 天休 1 天',
          days: [
            {
              day: 1,
              kind: 'train',
              focus: '胸+三头',
              exercises: [{ name: '卧推', sets: 4, reps: '8-12', note: null }],
            },
            {
              day: 2,
              kind: 'train',
              focus: '背+二头',
              exercises: [{ name: '高位下拉', sets: 4, reps: '8-12', note: null }],
            },
          ],
          notes: ['可用器械按「健身房」默认。'],
          ai_generated: true,
          citations: [
            {
              citation_id: 'C1',
              creator: '测试博主',
              title: '三分化训练安排',
              url: 'https://example.com/v',
              start_ts: 12,
              short_quote: '每个部位每周练两次比较稳',
            },
          ],
          basis: [{ claim: '每个部位每周练两次比较稳', citation_id: 'C1' }],
          has_source: true,
          no_source_notice: null,
        }}
      />,
    );
    expect(screen.getByText('三分化周计划')).toBeDefined();
    expect(screen.getByText('AI 编排')).toBeDefined();
    expect(screen.getByText('三分化 · 练 3 天休 1 天')).toBeDefined();
    expect(screen.getAllByText('卧推').length).toBeGreaterThan(0);
    expect(screen.getByText('第1天')).toBeDefined();
    expect(screen.getByText('第2天')).toBeDefined();
    expect(screen.getByText('高位下拉')).toBeDefined();
    expect(screen.getAllByText('4 组 × 8-12')).toHaveLength(2);
    // 表格可横向滚动：PageSwipe 不能把这个手势抢去换页
    expect(document.querySelector('.plan-wrap')?.hasAttribute('data-swipe-ignore')).toBe(true);
    expect(screen.queryByText('休息')).toBeNull();
    expect(screen.getByText('测试博主')).toBeDefined();
    expect(screen.getByText('可用器械按「健身房」默认。')).toBeDefined();
  });

  it('plan：没有来源就明确标注由 AI 编排', () => {
    render(
      <CardView
        card={{
          kind: 'plan',
          title: '周计划',
          split: '二分化',
          cycle: '练 2 天休 1 天',
          days: [{ day: 1, kind: 'train', focus: '全身', exercises: [] }],
          notes: [],
          ai_generated: true,
          citations: [],
          basis: [],
          has_source: false,
          no_source_notice: '这次没找到能直接引用的博主原片；动作与组次由 AI 编排。',
        }}
      />,
    );
    const note = screen.getByText('这次没找到能直接引用的博主原片；动作与组次由 AI 编排。');
    expect(note.className).toContain('is-disclaimer');
  });

  it('数据不足卡：只说缺什么，不给建议', () => {
    render(<LowDataCard missing={['sets', 'baseline']} />);
    expect(screen.getByText('暂时算不出判定')).toBeDefined();
    expect(screen.getByText('数据不足')).toBeDefined();
    expect(screen.getByText('还差 2 项才能算趋势')).toBeDefined();
    expect(screen.getByText('缺数据时我只说明缺什么，不给建议 —— 硬给就是在猜。')).toBeDefined();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

const baseAssessment: AssessmentCard = {
  kind: 'assessment',
  assessment_id: 'a-1',
  trigger: 'hook',
  verdict: { ...hook, baseline: 3200, delta_pct: 12.5 },
  advice: '这次背部容量比上次高。',
  advice_claims: [
    { claim: '你的背部容量上升 12.5%', basis: 'personal_data', citation_id: null },
    { claim: '背部训练要注意全程控制', basis: 'source', citation_id: 'c-1' },
  ],
  has_source: true,
  citations: [
    {
      citation_id: 'c-1',
      creator: '谭成义',
      title: '背部训练要点',
      url: 'https://example.com/video',
      start_ts: 61,
      short_quote: '全程控制，别甩。',
    },
  ],
  no_source_notice: null,
};

describe('评估卡片的有源 / 无源区分', () => {
  it('有源：标签 + 编号建议 + 博主 / 视频 / 时间戳 / 看原片', () => {
    render(<AssessmentCardView card={baseAssessment} />);
    expect(screen.getByText('有来源')).toBeDefined();
    expect(screen.getByText('谭成义')).toBeDefined();
    expect(screen.getByText('背部训练要点')).toBeDefined();
    expect(screen.getByText('1:01')).toBeDefined();
    const link = screen.getByRole('link', { name: '看原片 1:01' });
    expect(link.getAttribute('href')).toBe('https://example.com/video');
    // 不渲染切片原文
    expect(screen.queryByText('全程控制，别甩。')).toBeNull();
  });

  it('起点不足 1 秒：不显示 0:00 这类时间点', () => {
    render(
      <AssessmentCardView
        card={{
          ...baseAssessment,
          citations: [
            {
              citation_id: 'c-1',
              creator: '谭成义',
              title: '背部训练要点',
              url: 'https://example.com/video',
              start_ts: 0.4,
              short_quote: '全程控制，别甩。',
            },
          ],
        }}
      />,
    );
    expect(screen.queryByText('0:00')).toBeNull();
    expect(screen.getByRole('link', { name: '看原片' })).toBeDefined();
  });

  it('无源：虚线标签 + nosrc 块，无链接', () => {
    render(
      <AssessmentCardView
        card={{
          ...baseAssessment,
          has_source: false,
          citations: [],
          no_source_notice: '知识库里没有找到可直接支撑的博主原话。',
        }}
      />,
    );
    expect(screen.getByText('无来源')).toBeDefined();
    expect(screen.getByText('知识库里没有找到可直接支撑的博主原话。')).toBeDefined();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getAllByText(/由 AI 通用知识生成/).length).toBe(2);
  });
});
const v2Assessment: AssessmentCard = {
  ...baseAssessment,
  verdict: {
    version: 2,
    metric: 'multi',
    headline_signal: 0,
    signals: [
      {
        metric: 'e1rm',
        scope: { kind: 'exercise', id: 'bench', label: '卧推', from: '2026-11-25', to: '2026-12-02' },
        current: 91.83,
        baseline: 88.67,
        baseline_kind: 'prev_same_exercise',
        delta: 3.16,
        delta_pct: 3.56,
        reference: null,
        status: 'above',
        confidence: 'high',
      },
      {
        metric: 'relative_strength',
        scope: { kind: 'exercise', id: 'bench', label: '卧推', from: '2026-11-25', to: '2026-12-02' },
        current: 1.15,
        baseline: 1.11,
        baseline_kind: 'prev_same_exercise',
        delta: 0.04,
        delta_pct: 3.6,
        reference: null,
        status: 'above',
        confidence: 'high',
      },
      {
        metric: 'weekly_sets',
        scope: { kind: 'group', id: 'chest', label: '胸', from: '2026-12-01', to: '2026-12-02' },
        current: 8,
        baseline: 6,
        baseline_kind: 'rolling_4w',
        delta: 2,
        delta_pct: 33.33,
        reference: null,
        status: 'above',
        confidence: 'medium',
      },
    ],
    coverage: {
      working_sets: 8,
      warmup_sets: 2,
      inferred_sets: 1,
      unclassified_sets: 0,
      recognized_ratio: 1,
      missing: ['split_label'],
    },
    scope: { split_label: null },
    current: 91.83,
    baseline: 88.67,
    delta_pct: 3.56,
    baseline_kind: 'prev_same_exercise',
  },
  advice: '卧推 e1RM 比上次高，先保持动作质量。',
  advice_claims: [{ claim: '卧推 e1RM 91.83kg', basis: 'personal_data', citation_id: null }],
  has_source: false,
  citations: [],
};

describe('评估卡片 v2 多信号', () => {
  it('headline 用 e1RM 措辞，信号行展示周组数与本人 4 周均值', () => {
    render(<AssessmentCardView card={v2Assessment} />);
    expect(screen.getByText(/卧推估算 e1RM 91.8 kg/)).toBeDefined();
    expect(screen.getAllByText('卧推').length).toBeGreaterThan(0);
    expect(screen.getByText('胸')).toBeDefined();
    expect(screen.getByText('8 加权组')).toBeDefined();
    expect(screen.getByText('1.15×')).toBeDefined();
    expect(screen.getByText('高于 4 周均值')).toBeDefined();
    expect(screen.getByText(/8 个正式组/)).toBeDefined();
    expect(screen.getByText(/1 组为系统推测/)).toBeDefined();
  });
});
