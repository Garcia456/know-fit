/**
 * 前端只镜像用到的对外契约字段。
 * 🔴 不出现 text / content / transcript —— 界面没有渲染全文的通道。
 */

export type Intent =
  | 'record'
  | 'edit'
  | 'query'
  | 'assess'
  | 'mixed'
  | 'plan'
  | 'knowledge'
  | 'chat'
  | 'reject'
  | 'boundary'
  | 'weight';
export type RecordStatus = 'complete' | 'incomplete';
export type MissingField = 'exercises' | 'reps' | 'weight_kg';
export type RefusalReason = 'medical' | 'medication' | 'extreme_diet' | 'off_topic';
export type SetType = 'warmup' | 'working';
export type SetTag = 'failure' | 'drop' | 'rest_pause';
export interface SetDrop {
  weight_kg: number | null;
  reps: number | null;
}
export type MealType = 'breakfast' | 'lunch' | 'dinner' | 'snack';

export interface VolumeHook {
  metric: 'volume';
  scope: { split_label: string | null };
  current: number;
  baseline: number | null;
  delta_pct: number | null;
  baseline_kind: 'prev_same_split';
}

export type AssessmentSignalMetric =
  | 'hard_sets'
  | 'weekly_sets'
  | 'tonnage'
  | 'e1rm'
  | 'relative_strength'
  | 'bodyweight'
  | 'adherence'
  | 'pr';

export interface AssessmentSignal {
  metric: AssessmentSignalMetric;
  scope: {
    kind: 'session' | 'exercise' | 'muscle' | 'group' | 'week' | 'body';
    id: string | null;
    label: string | null;
    from: string | null;
    to: string | null;
  };
  current: number | null;
  baseline: number | null;
  baseline_kind:
    | 'prev_same_exercise'
    | 'prev_same_split'
    | 'prev_week'
    | 'rolling_4w'
    | 'reference_band'
    | 'none';
  delta: number | null;
  delta_pct: number | null;
  reference: { low: number; high: number } | null;
  status: 'above' | 'within' | 'below' | 'insufficient';
  confidence: 'high' | 'medium' | 'low';
}

export interface AssessmentVerdict {
  version: 2;
  metric: 'multi';
  headline_signal: number;
  signals: AssessmentSignal[];
  coverage: {
    working_sets: number;
    warmup_sets: number;
    inferred_sets: number;
    unclassified_sets: number;
    recognized_ratio: number | null;
    missing: string[];
  };
  scope: { split_label: string | null };
  current: number;
  baseline: number | null;
  delta_pct: number | null;
  baseline_kind: AssessmentSignal['baseline_kind'];
}

export type Verdict = VolumeHook | AssessmentVerdict;

export interface Citation {
  citation_id: string;
  creator: string;
  title: string;
  url: string;
  start_ts: number;
  short_quote: string;
}

export interface AdviceClaim {
  claim: string;
  basis: 'personal_data' | 'source';
  citation_id: string | null;
}

export interface AssessmentCard {
  kind: 'assessment';
  assessment_id: string;
  trigger: 'explicit' | 'hook';
  verdict: Verdict;
  advice: string;
  advice_claims: AdviceClaim[];
  has_source: boolean;
  citations: Citation[];
  no_source_notice: string | null;
}

export interface WorkoutCardSet {
  weight_kg: number | null;
  reps: number | null;
  set_type: SetType;
  is_inferred: boolean;
  /** 自重动作叠加的体重 */
  bodyweight_kg?: number | null;
  tags?: SetTag[];
  drops?: SetDrop[] | null;
}

export interface WorkoutCardExercise {
  raw_name: string;
  exercise_id: string | null;
  name_zh: string | null;
  region_fallback: string | null;
  name_confidence: 'high' | 'low';
  is_bodyweight?: boolean;
  sets: WorkoutCardSet[];
  volume_kg: number;
  working_sets: number;
}

export interface WorkoutCard {
  kind: 'workout';
  session_id: string;
  date: string;
  split_label: string | null;
  status: RecordStatus;
  missing_fields: MissingField[];
  exercises: WorkoutCardExercise[];
  volume_kg: number;
  working_sets: number;
  note: string | null;
  hook: Verdict | null;
}

export interface MealItem {
  raw_desc: string;
  qty: number | null;
  unit: string | null;
  qty_confidence: 'high' | 'low';
  estimation_basis: string | null;
}

export interface MealCard {
  kind: 'meal';
  meal_type: MealType | null;
  items: MealItem[];
}

export interface ChatCard {
  kind: 'chat';
  reply: string;
}

export interface KnowledgeClaim {
  claim: string;
  citation_id: string | null;
}

export interface KnowledgeCard {
  kind: 'knowledge';
  answer: string;
  claims: KnowledgeClaim[];
  citations: Citation[];
  has_source: boolean;
  no_source_notice: string | null;
  /** 还没用邀请码解锁知识库 —— 与「检索了但没找到」是两件事 */
  knowledge_disabled: boolean;
}

export interface PlanExercise {
  name: string;
  sets: number | null;
  reps: string;
  note: string | null;
}

export interface PlanDay {
  day: number;
  kind: 'train' | 'rest';
  focus: string | null;
  exercises: PlanExercise[];
}

export interface PlanCard {
  kind: 'plan';
  title: string;
  split: string;
  cycle: string;
  days: PlanDay[];
  notes: string[];
  ai_generated: boolean;
  citations: Citation[];
  basis: KnowledgeClaim[];
  has_source: boolean;
  no_source_notice: string | null;
}

export interface RefusalCard {
  kind: 'refusal';
  reply: string;
  reason: RefusalReason;
}

export interface BoundaryCard {
  kind: 'boundary';
  reply: string;
}

export interface CorrectionCard {
  kind: 'correction';
  session_id: string;
  date: string;
  split_label: string | null;
  exercise_index: number;
  old_weight_kg: number;
  new_weight_kg: number;
  corrected_sets: number;
  exercises: WorkoutCardExercise[];
  volume_kg: number;
  working_sets: number;
}

export interface WeightCard {
  kind: 'weight';
  date: string;
  weight_kg: number;
}

export type TurnCard =
  | WorkoutCard
  | MealCard
  | ChatCard
  | PlanCard
  | KnowledgeCard
  | RefusalCard
  | BoundaryCard
  | CorrectionCard
  | WeightCard;

export interface AssessmentLookup {
  status: 'ok' | 'none' | 'not_found' | 'insufficient';
  missing: string[];
}

export interface BackfillPrompt {
  nudge_id: string;
  pending_id: string;
  target_date: string;
  split_label: string | null;
  source: 'mentioned' | 'gap';
  message_code: 'mentioned' | 'gap';
}

export interface TurnResponse {
  turn_id: string;
  conversation_id: string;
  intent: Intent;
  card: TurnCard | null;
  assessment: AssessmentCard | null;
  assessment_lookup: AssessmentLookup | null;
  backfill?: BackfillPrompt | null;
  notices: string[];
}

export interface AssessmentResponse {
  card: AssessmentCard | null;
  notices: string[];
  lookup_status: 'ok' | 'none' | 'not_found' | 'insufficient';
  missing: string[];
}

export interface SessionListItem {
  session_id: string;
  date: string;
  split_label: string | null;
  status: RecordStatus;
}

export interface SessionListResponse {
  sessions: SessionListItem[];
}

export interface SessionExercise {
  raw_name: string;
  exercise_id: string | null;
  name_zh: string | null;
  region_fallback: string | null;
  name_confidence: 'high' | 'low' | null;
  is_bodyweight?: boolean;
  sets: WorkoutCardSet[];
}

export interface SessionVolume {
  session_id: string;
  total_volume_kg: number;
  working_sets: number;
  warmup_sets: number;
  skipped_sets: number;
  inferred_sets: number;
  by_muscle: Record<string, number>;
  unrecognized_exercises: number;
}

export interface WeeklyVolumePoint {
  week_start: string;
  total_volume_kg: number;
  working_sets: number;
  hard_sets: number;
}

export interface WeeklyVolume {
  weeks: WeeklyVolumePoint[];
  this_week_kg: number;
  last_week_kg: number;
  delta_pct: number | null;
}

export interface WeightPoint {
  date: string;
  weight_kg: number;
}

export interface WeightHistory {
  points: WeightPoint[];
  latest: WeightPoint | null;
  delta_kg: number | null;
}

export interface StatsDay {
  date: string;
  total_volume_kg: number;
  working_sets: number;
  hard_sets: number;
}

/** 单个动作在某个肌群上的有效组贡献 */
export interface ExerciseHardSet {
  exercise_id: string | null;
  name: string;
  hard_sets: number;
  weighted_sets: number;
}

export interface MuscleHardSet {
  id: string;
  name_zh: string;
  hard_sets: number;
  sources: ExerciseHardSet[];
}

/** 展示组：参考区间由服务端下发，前端不再复制肌群配置 */
export interface MuscleGroupHardSet {
  id: string;
  name_zh: string;
  weekly_low: number;
  weekly_high: number;
  hard_sets: number;
  muscles: MuscleHardSet[];
}

export interface UnclassifiedHardSets {
  hard_sets: number;
  by_region: Record<string, number>;
  region_labels: Record<string, string>;
  unrecognized_hard_sets: number;
  exercises: { name: string; hard_sets: number; region_fallback: string | null }[];
}

export interface PreviousStats {
  from: string;
  to: string;
  hard_sets: number;
  delta: number;
  delta_pct: number | null;
}

export interface StatsRange {
  from: string;
  to: string;
  days: StatsDay[];
  total_volume_kg: number;
  working_sets: number;
  /** 原始正式组数，每组只算一次 */
  hard_sets: number;
  /** 20 区加权组数（主 1.0 / 次 0.5 / 第三档 0.25） */
  by_muscle_sets: Record<string, number>;
  by_group_sets: Record<string, number>;
  muscle_groups: MuscleGroupHardSet[];
  unclassified: UnclassifiedHardSets;
  previous: PreviousStats;
  inferred_hard_sets: number;
  warmup_sets: number;
  training_days: number;
  by_muscle: Record<string, number>;
  weight_points: WeightPoint[];
  weight_latest: WeightPoint | null;
  weight_delta_kg: number | null;
}

export interface HistoryItem {
  session_id: string;
  date: string;
  split_label: string | null;
  status: RecordStatus;
  missing_fields: MissingField[];
  exercise_count: number;
  working_sets: number;
  volume_kg: number;
  exercise_names: string[];
}

export interface HistoryResponse {
  items: HistoryItem[];
}

export type DayStateValue = 'trained' | 'rest' | 'unlogged';
export type DayReason = 'planned_rest' | 'deload' | 'sick' | 'travel' | 'busy' | 'other';

export interface DayStateItem {
  date: string;
  state: DayStateValue;
  reason: DayReason | null;
}

export interface DayStatesResponse {
  days: DayStateItem[];
}

export interface SessionDetail {
  session_id: string;
  date: string;
  split_label: string | null;
  status: RecordStatus;
  missing_fields: MissingField[];
  note: string | null;
  exercises: SessionExercise[];
  volume: SessionVolume;
  hook: Verdict;
}

export type Gender = '男' | '女' | '其他';

/** 账号资料 —— 与身体档案（Profile）是两件事。 */
export interface Account {
  id: string;
  email: string;
  nickname: string;
  birthday: string | null;
  gender: Gender | null;
  bio: string | null;
  /** 压缩后的图片 data URL；null = 用昵称首字 */
  avatar: string | null;
  age: number | null;
  created_at: string;
  /** 是否已用邀请码解锁知识库（RAG） */
  invite_unlocked: boolean;
  /** 邮箱是否验证通过 —— 免费额度只在验证后发放 */
  email_verified: boolean;
  /** 已用掉的免费对话次数 */
  free_turns_used: number;
  /** 服务端配置的免费次数上限 */
  free_turns_limit: number;
}

export interface AccountInput {
  nickname: string;
  birthday: string | null;
  gender: Gender | null;
  bio: string | null;
  avatar?: string | null;
}

/** 已保存 Key 的展示信息 —— 服务端只给末 4 位，不回显明文 */
export interface AiKeySummary {
  configured: boolean;
  model: string;
  hint: string;
  updated_at: string;
}

/** 设置页「AI 模型」：资格 + 额度 + Key 状态 + 可选模型 */
export interface AccountAi {
  email_verified: boolean;
  invite_unlocked: boolean;
  quota: { used: number; limit: number; remaining: number };
  key: AiKeySummary | null;
  models: string[];
}

export interface ClearTrainingResult {
  sessions: number;
  assessments: number;
  turns: number;
  nudges: number;
}

export type Goal = '增肌' | '减脂' | '维持' | '增肌+减脂';

export type TrainingFrequency = '二分化' | '三分化' | '四分化' | '五分化' | '不规律';

/** RPE 偏好：平时每组大约练到几分（7–10）；null = 不确定 */
export type DefaultRpe = 7 | 8 | 9 | 10;

export interface Profile {
  height_cm: number | null;
  weight_kg: number | null;
  weight_date: string | null;
  goal: Goal | null;
  training_frequency: TrainingFrequency | null;
  default_rpe: DefaultRpe | null;
  training_years: number | null;
  training_months: number | null;
  updated_at: string;
}

export type ProfileInput = Omit<Profile, 'updated_at' | 'weight_date'>;

export type NudgeType = '补全' | '断流' | '补记';

export interface Nudge {
  id: string;
  type: NudgeType;
  session_id: string | null;
  target_date: string | null;
  message: string;
}

export interface NudgeNextResponse {
  nudge: Nudge | null;
}

export interface ConversationSummary {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  pinned_at: string | null;
  last_message: string | null;
}

export interface ConversationMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  intent: Intent | null;
  response: TurnResponse | null;
  created_at: string;
}

export interface ConversationDetail extends ConversationSummary {
  messages: ConversationMessage[];
}

export interface ConversationListResponse {
  conversations: ConversationSummary[];
}