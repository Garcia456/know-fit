import { EDIT_FIXTURES, EMPTY_WORKOUT, EXTRACTION_FIXTURES, GOLDEN_INTENTS } from './fixtures.js';
import { classifyClaimType } from '../kb/claimJudge.js';
import { NO_SOURCE_SYSTEM } from '../assessment/prompts.js';
import { KNOWLEDGE_NO_SOURCE_SYSTEM } from '../knowledge/prompts.js';
import type { ChatRequest, LlmClient } from './client.js';
import { llmEntry, type UsageRecorder } from './usage.js';
import type { Intent } from '../contracts/extraction.js';

/** 闸② 替身看到这段就判不支撑 —— check-dev 靠它造「有候选但核验不过」 */
export const FAKE_UNSUPPORTED_MARK = '【不支撑】';

/**
 * 确定性替身 —— CI 与测试只用它，因此**永不联网、永不需要 key**。
 *
 * 它按 fixture 返回固定结构，**并且用调用方传进来的 schema 校验**
 * —— 于是「契约被动过」这种事在替身档就会暴露，不用等到真实调用。
 */

// 顺序有讲究：先判闲聊 —— 「我不太想练了」同时含「练」，但不该被当记录
// ⚠️ 关键词只能是**子串**：「不想」匹配不到「不太想」（中间隔了个「太」）
const EDIT_HINTS = ['改成', '改为', '改到', '换成', '调成', '更正', '记错了', '说错了'];
const APPEND_HINTS = ['补充', '追加', '再补', '加一个', '加个'];
const SET_FRAGMENT = /第\s*[一二三四五六七八九十\d]+\s*组/;
const QUERY_HINTS = [
  '练了什么', '练了啥', '练的什么', '练过什么', '训练记录', '查一下', '看看记录', '做了什么训练',
  '容量',
];
const CHAT_HINTS = ['不太想', '懒得', '没动力', '心情', '烦', '累', '放弃', 'emo', '休息', 'hi', 'hello', '你好', '嗨', '在吗', '你是谁', '你能干嘛', '你能做什么'];
const PLAN_HINTS = ['训练计划', '健身计划', '力量训练计划', '周计划'];
const KNOWLEDGE_HINTS = ['推荐动作', '有什么动作', '怎么练', '练法', '动作要领', '新手', '组间休息', '做标准', '替代动作'];
const ASSESS_HINTS = ['够不够', '怎么样', '行不行', '够吗', '看下', '看看', '帮我看', '评估', '建议'];
const RECORD_HINTS = [
  '卧推', '深蹲', '硬拉', '飞鸟', '划船', '推', '拉', '蹲', '练', '组', '次',
  'kg', 'KG', '磅', '吃', '喝', '米饭', '鸡蛋',
];

const has = (input: string, hints: string[]) => hints.some((h) => input.includes(h));

function classifyIntent(input: string): Intent {
  // 黄金集里的原句以它为准 —— 免得关键词表与 fixtures 各说各话
  const golden = GOLDEN_INTENTS[input];
  if (golden) return golden;

  if (/体重|称了/.test(input)) return 'weight';
  if (has(input, EDIT_HINTS)) return 'edit';
  // 「补充刚刚的训练」「第3组10个」是在已有训练上追加；没有动作名时后面会追问
  if (has(input, APPEND_HINTS) || SET_FRAGMENT.test(input)) return 'append';
  if (has(input, QUERY_HINTS)) return 'query';
  if (has(input, CHAT_HINTS)) return 'chat';
  if (has(input, PLAN_HINTS)) return 'plan';
  if (has(input, KNOWLEDGE_HINTS)) return 'knowledge';
  const assess = has(input, ASSESS_HINTS);
  const record = has(input, RECORD_HINTS);
  if (assess && record) return 'mixed';
  if (assess) return 'assess';
  if (record) return 'record';
  return 'chat';
}

/** 评估提示里第一行的判定 JSON —— 替身照着它编 claim，不猜 */
function verdictFromInput(input: string): {
  current: number;
  baseline: number | null;
  delta_pct: number | null;
  metric: string;
  label: string;
} | null {
  const line = input.match(/^判定：(.+)$/m)?.[1];
  if (!line) return null;
  try {
    const v = JSON.parse(line) as Record<string, unknown>;
    if (v.version === 2 && Array.isArray(v.signals)) {
      const idx = typeof v.headline_signal === 'number' ? v.headline_signal : 0;
      const signal = v.signals[idx] as Record<string, unknown> | undefined;
      if (signal && typeof signal.current === 'number') {
        const scope = (signal.scope ?? {}) as Record<string, unknown>;
        return {
          current: signal.current,
          baseline: typeof signal.baseline === 'number' ? signal.baseline : null,
          delta_pct: typeof signal.delta_pct === 'number' ? signal.delta_pct : null,
          metric: typeof signal.metric === 'string' ? signal.metric : 'hard_sets',
          label: typeof scope.label === 'string' ? scope.label : '这次',
        };
      }
    }
    if (typeof v.current !== 'number') return null;
    return {
      current: v.current,
      baseline: typeof v.baseline === 'number' ? v.baseline : null,
      delta_pct: typeof v.delta_pct === 'number' ? v.delta_pct : null,
      metric: 'tonnage',
      label: '这次训练',
    };
  } catch {
    return null;
  }
}

/** 闸② 的替身结果：候选里有标记就判不支撑，否则从第一个窗口起 */
function gateFixture(input: string): { results: unknown[] } {
  const pair = /<建议 id="(C\d+)">([\s\S]*?)<\/建议>\n<候选 id="(K\d+)">([\s\S]*?)<\/候选>/g;
  const results = [...input.matchAll(pair)].map((m) => {
    const [, claimId, , candidateId, block] = m;
    const no = { claim_id: claimId, candidate_id: candidateId, supported: false, from_window: 0 };
    if (block!.includes(FAKE_UNSUPPORTED_MARK)) {
      return { ...no, reason: '替身标记：不支撑' };
    }
    if (!/<窗口 i="\d+">/.test(block!)) return { ...no, reason: '替身：没有窗口' };
    return { claim_id: claimId, candidate_id: candidateId, supported: true, from_window: 0, reason: '替身：片段直接支撑' };
  });
  return { results };
}

export function createFakeClient(options: { usage?: UsageRecorder } = {}): LlmClient {
  const usage = options.usage;
  return {
    model: 'fake-llm',
    async structured(req) {
      const input = req.input.trim();
      let raw: unknown;

      if (req.name === 'intent') {
        raw = { intent: classifyIntent(input) };
      } else if (req.name === 'weight') {
        const m = input.match(/(\d+(?:\.\d+)?)\s*(kg|公斤|千克|斤|磅|lb)?/i);
        const rawValue = m ? Number(m[1]) : null;
        const unit = m?.[2] ?? '';
        const weight =
          rawValue === null
            ? null
            : unit === '斤'
              ? rawValue / 2
              : /磅|lb/i.test(unit)
                ? rawValue * 0.4536
                : rawValue;
        raw = {
          weight_kg: weight === null ? null : Math.round(weight * 10) / 10,
          day_hint: input.includes('昨天') ? '昨天' : input.includes('今天') ? '今天' : null,
        };
      } else if (req.name === 'query') {
        const hint = input.match(
          /(\d{4}-\d{1,2}-\d{1,2}|\d{4}年\d{1,2}月\d{1,2}[号日]?|\d{1,2}月\d{1,2}[号日]?|\d{1,2}[号日]|最近\s*[1-9\d]+\s*个?周|近\s*[1-9\d]+\s*个?周|本周|这周|上周|今天|昨天|前天)/,
        );
        raw = { day_hint: hint ? hint[1] : null };
      } else if (req.name === 'extraction') {
        raw = EXTRACTION_FIXTURES[input] ?? EMPTY_WORKOUT;
      } else if (req.name === 'edit') {
        raw = EDIT_FIXTURES[input] ?? {
          target: { day_hint: null, exercise_name: null },
          changes: { day_hint: null, exercise_name: null, weight_kg: null, reps: null },
        };
      } else if (req.name === 'claim_type') {
        raw = { claim_type: classifyClaimType(input) };
      } else if (req.name === 'build_query') {
        raw = { query: '训练 容量 调整' };
      } else if (req.name === 'draft_advice') {
        const v = verdictFromInput(input);
        if (!v) throw new Error('替身 draft_advice 找不到判定 JSON');
        const hasCandidate = /<候选 id="K0">/.test(input);
        const change =
          v.delta_pct === null ? '' : `，变化 ${Math.abs(v.delta_pct)}%`;
        const personalText =
          v.metric === 'e1rm'
            ? `${v.label}估算 e1RM ${v.current}kg${change}`
            : v.metric === 'weekly_sets'
              ? `这周${v.label}累计 ${v.current} 组`
              : v.metric === 'hard_sets'
                ? `这次${v.label} ${v.current} 个有效组${change}`
                : `本次训练容量 ${v.current}kg` +
                  (v.baseline === null ? '' : `，上次同 split 是 ${v.baseline}kg`) +
                  change;
        const personal = {
          claim: personalText,
          basis: 'personal_data',
          source_index: null,
        };
        raw = hasCandidate
          ? {
              claims: [
                personal,
                { claim: '先把训练节奏稳住，再考虑加重量', basis: 'source', source_index: 0 },
              ],
            }
          : { claims: [personal] };
      } else if (req.name === 'draft_knowledge') {
        raw = { claims: [{ claim: '先把动作做标准，再逐步加重量', source_index: 0 }] };
      } else if (req.name === 'plan') {
        const count = Number(input.match(/训练日数量：(\d+)/)?.[1] ?? 3);
        const focuses = ['胸+三头', '背+二头', '腿+肩', '全身'];
        raw = {
          title: '周训练计划',
          training_days: Array.from({ length: count }, (_, i) => ({
            focus: focuses[i % focuses.length],
            exercises: [
              { name: '卧推', sets: 4, reps: '8-12', note: null },
              { name: '划船', sets: 4, reps: '8-12', note: null },
              { name: '深蹲', sets: 3, reps: '10-12', note: null },
            ],
          })),
        };
      } else if (req.name === 'verify_citation') {
        raw = gateFixture(input);
      } else {
        throw new Error(`替身没有「${req.name}」这条 fixture —— 要在 fixtures.ts 里补`);
      }

      // 用调用方的 schema 校验：替身也必须守契约
      const parsed = req.schema.parse(raw);
      // 替身没有真实 token：记一条 null —— CI 验的是「管道接上了」，不是金额
      usage?.record(llmEntry({ label: req.name, model: 'fake-llm', usage_metadata: null }));
      return parsed;
    },

    async generate(req: ChatRequest): Promise<string> {
      usage?.record(llmEntry({ label: 'generate', model: 'fake-llm', usage_metadata: null }));
      if (req.system === NO_SOURCE_SYSTEM) {
        const v = verdictFromInput(req.input);
        if (v?.metric === 'e1rm') return `${v.label}的 e1RM 先保持住，动作质量稳了再考虑加重量。`;
        if (v?.metric === 'weekly_sets') return `${v.label}这周的组数先按当前节奏练，下一周再看变化。`;
        if (v?.metric === 'hard_sets') return `这次${v.label}的组数先保持，动作质量稳了再考虑加量。`;
        return '先把动作质量和组数稳住，下一轮再考虑加重量。';
      }
      if (req.system === KNOWLEDGE_NO_SOURCE_SYSTEM) {
        return '练胸可以先从卧推、上斜哑铃卧推和飞鸟入手，先把动作轨迹做稳，再逐步加重量。';
      }
      if (/你是谁|你能干嘛|你能做什么|介绍一下你/.test(req.input)) {
        return '我是你的健身/训练助手。我可以帮你记录训练和饮食、评估训练量，也能回答动作和练法。';
      }
      if (/^(hi|hello|你好|嗨|哈喽|在吗)/i.test(req.input.trim())) {
        return '你好，我是你的健身/训练助手。想记训练、看看练得够不够，或者问动作怎么练，都可以直接说。';
      }
      if (req.input.includes('不太想')) return '不想练就歇一天，明天状态回来了再上 —— 少练一次不影响结果。';
      return '我在。想记训练、看评估，或者问动作怎么练，都可以直接说。';
    },
  };
}