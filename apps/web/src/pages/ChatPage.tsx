import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { useSearchParams, Link } from 'react-router';
import {
  ApiError,
  getConversation,
  postAssessment,
  postNudgeAction,
  postNudgeNext,
  postTurn,
} from '../api/client';
import type {
  AssessmentCard,
  BackfillPrompt,
  ConversationMessage,
  Nudge,
  TurnResponse,
} from '../api/types';
import { writeConversationId } from '../lib/conversation';
import { formatRelativeDay } from '../lib/format';
import { AssessmentCardView } from '../components/AssessmentCardView';
import { BackfillPromptView } from '../components/BackfillPrompt';
import { CardView } from '../components/CardView';
import { Composer } from '../components/Composer';
import { CompletionPanel } from '../components/CompletionPanel';
import { LowDataCard } from '../components/LowDataCard';
import { Reveal } from '../components/Reveal';
import { ThinkingIndicator } from '../components/ThinkingIndicator';
import { VerifyEmailBanner } from '../components/VerifyEmailBanner';
import { ChevronRightIcon } from '../components/Icons';

const DRAFT_KEY = 'know-fit:chat-draft';
/** 「思考中」至少显示这么久，免得一闪而过 */
const MIN_THINKING_MS = 1000;

/** 只放不需要上下文、不读任何数据的知识问题 —— 点了直接发 */
const QUICK_ASKS = ['练胸有什么推荐动作', '深蹲怎么练才标准', '增肌一周练几次', '卧推加不上去怎么办'];

interface Entry {
  id: string;
  user: string;
  response: TurnResponse;
  extraAssessments: AssessmentCard[];
  assessmentNotices: string[];
  assessmentError: string | null;
  /** 判定算不出时缺的项；null 表示不缺 */
  lowData: string[] | null;
  /** 从库恢复的历史轮：不重放补记提示，提示只对刚发生的记录出现 */
  fromHistory?: boolean;
}

function readDraft(): string {
  try {
    return localStorage.getItem(DRAFT_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeDraft(value: string): void {
  try {
    if (value) localStorage.setItem(DRAFT_KEY, value);
    else localStorage.removeItem(DRAFT_KEY);
  } catch {
    // 隐私模式 / 存储被禁：不阻塞发送
  }
}

let nextId = 0;
function makeId(): string {
  nextId += 1;
  return `entry-${nextId}`;
}

/** 库里的消息还原成屏上的轮次：一条用户消息 + 紧跟的助手响应 */
function entriesFromMessages(messages: ConversationMessage[]): Entry[] {
  const entries: Entry[] = [];
  let user: string | null = null;
  for (const message of messages) {
    if (message.role === 'user') {
      user = message.content;
      continue;
    }
    if (!message.response) continue;
    entries.push({
      id: `restored-${message.id}`,
      user: user ?? '',
      response: message.response,
      extraAssessments: [],
      assessmentNotices: [],
      assessmentError: null,
      lowData:
        message.response.assessment_lookup?.status === 'insufficient'
          ? message.response.assessment_lookup.missing
          : null,
      fromHistory: true,
    });
    user = null;
  }
  return entries;
}

interface Props {
  /** 顶栏「创建新会话」递增；变化即清空视图与草稿 */
  resetToken: number;
  /** 当前会话 —— 从抽屉选中或刷新恢复时变化 */
  activeConversationId?: string | null;
  onConversationChange?: (id: string | null) => void;
  /** 会话页是否在前台；隐藏时不挂输入栏，避免在 display:none 里量高度 */
  active?: boolean;
}

export function ChatPage({
  resetToken,
  activeConversationId,
  onConversationChange,
  active = true,
}: Props) {
  const [draft, setDraft] = useState(readDraft);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [sending, setSending] = useState(false);
  /** 已发出、还没回来的那句 —— 先把气泡画出来 */
  const [pending, setPending] = useState<{ id: string; text: string } | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [failedMessage, setFailedMessage] = useState<string | null>(null);
  /** 额度 / 邮箱未验证挡住 —— 重试没用，给一个去设置页的入口 */
  const [quotaBlocked, setQuotaBlocked] = useState(false);
  const [assessingSessionId, setAssessingSessionId] = useState<string | null>(null);
  const [nudge, setNudge] = useState<Nudge | null>(null);
  const [nudgeDone, setNudgeDone] = useState(false);
  const [nudgeBusy, setNudgeBusy] = useState(false);
  const [backfillBusy, setBackfillBusy] = useState<string | null>(null);
  const [hiddenBackfills, setHiddenBackfills] = useState<string[]>([]);
  const [backfillChip, setBackfillChip] = useState<{
    target_date: string;
    split_label: string | null;
  } | null>(null);
  const [params, setParams] = useSearchParams();
  const reduced = useReducedMotion();
  const nudgeRequested = useRef(false);
  /** 用户没主动往上翻时，新消息才把视图带到最下面 */
  const stickToBottom = useRef(true);
  const lastReset = useRef(resetToken);
  /** 已经画出来的会话 —— 发送后自己写进来的响应不必再拉一次 */
  const loadedConversation = useRef<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const draftRef = useRef(draft);

  // 进首页取一次提示；StrictMode 下也不会取两次（第二次会被服务端去重成 null）
  useEffect(() => {
    if (nudgeRequested.current) return;
    nudgeRequested.current = true;
    let alive = true;
    postNudgeNext()
      .then((r) => {
        if (alive) setNudge(r.nudge);
      })
      .catch(() => {
        // 提示拿不到不影响主流程
      });
    return () => {
      alive = false;
    };
  }, []);

  // 新会话 = 只清当前视图与草稿，不删库
  useEffect(() => {
    if (lastReset.current === resetToken) return;
    lastReset.current = resetToken;
    stickToBottom.current = true;
    setEntries([]);
    setPending(null);
    draftRef.current = '';
    setDraft('');
    writeDraft('');
    writeConversationId(null);
    loadedConversation.current = null;
    onConversationChange?.(null);
    setSendError(null);
    setFailedMessage(null);
    setQuotaBlocked(false);
    setParams({});
    setBackfillChip(null);
    setHiddenBackfills([]);
    setBackfillBusy(null);
  }, [resetToken, setParams, onConversationChange]);

  // 选中 / 刷新恢复：从库里把消息与卡片画回来
  useEffect(() => {
    const id = activeConversationId;
    if (!id || loadedConversation.current === id) return;
    let alive = true;
    getConversation(id)
      .then((detail) => {
        if (!alive) return;
        loadedConversation.current = id;
        // 换会话要回到新会话的底部，不能沿用上一个会话「用户正在往上翻」的状态
        stickToBottom.current = true;
        setEntries(entriesFromMessages(detail.messages));
        setSendError(null);
        setFailedMessage(null);
        setQuotaBlocked(false);
      })
      .catch((error) => {
        if (!alive) return;
        loadedConversation.current = null;
        if (error instanceof ApiError && error.status === 404) {
          writeConversationId(null);
          onConversationChange?.(null);
          return;
        }
        setSendError(error instanceof Error ? error.message : '会话读不出来');
      });
    return () => {
      alive = false;
    };
  }, [activeConversationId, onConversationChange]);

  useEffect(() => {
    if (!active) return;
    const el = bodyRef.current;
    if (!el) return;

    function scrollToBottom() {
      if (!el || !stickToBottom.current) return;
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
      } else {
        // 测试环境（jsdom）没有 scrollTo
        el.scrollTop = el.scrollHeight;
      }
    }

    // 立刻滚一次；Reveal 的高度动画结束后再补一次，错误条 / 补记提示才不会落在视口外
    const frame = requestAnimationFrame(scrollToBottom);
    const timer = window.setTimeout(scrollToBottom, 320);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [entries, pending, sendError, active, reduced]);

  function handleScroll(event: React.UIEvent<HTMLDivElement>) {
    const el = event.currentTarget;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  }

  const completeId = params.get('complete');

  async function handleNudge(action: '补全' | '忽略') {
    if (!nudge || nudgeBusy) return;
    setNudgeBusy(true);
    try {
      await postNudgeAction(nudge.id, action);
    } catch {
      // 动作没记上也不挡用户；提示只在本会话隐藏
    } finally {
      setNudgeBusy(false);
      setNudgeDone(true);
    }
    if (action === '补全' && nudge.type === '补全' && nudge.session_id) {
      setParams({ complete: nudge.session_id });
    }
  }

  function prefillBackfill(prompt: BackfillPrompt) {
    const text = `记录${formatRelativeDay(prompt.target_date)}训练：`;
    // 移动端必须在点击事件里同步 focus，异步请求回来后再聚焦会丢输入法。
    inputRef.current?.focus();
    updateDraft(text);
    const moveCaretToEnd = () => {
      inputRef.current?.setSelectionRange(text.length, text.length);
      inputRef.current?.scrollIntoView?.({ block: 'nearest' });
    };
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(moveCaretToEnd);
    } else {
      moveCaretToEnd();
    }
  }

  async function handleBackfill(prompt: BackfillPrompt, action: '补记' | '休息' | '忽略') {
    if (backfillBusy) return;
    if (action === '补记') prefillBackfill(prompt);
    setBackfillBusy(prompt.nudge_id);
    try {
      const result = await postNudgeAction(prompt.nudge_id, action);
      setHiddenBackfills((prev) =>
        prev.includes(prompt.nudge_id) ? prev : [...prev, prompt.nudge_id],
      );
      if (action === '补记') {
        setBackfillChip(
          result.prefill ?? {
            target_date: prompt.target_date,
            split_label: prompt.split_label,
          },
        );
      }
    } catch {
      setSendError('补记提示没处理成功，稍后再试');
    } finally {
      setBackfillBusy(null);
    }
  }

  function updateDraft(value: string) {
    draftRef.current = value;
    setDraft(value);
    writeDraft(value);
  }

  function cancelBackfill() {
    if (!backfillChip) return;
    const prefix = `记录${formatRelativeDay(backfillChip.target_date)}训练：`;
    // 取消补记时移除由「忘记了，现在补上」带进来的前缀；
    // 如果用户已经补了细节，只清前缀，不吞掉用户输入。
    if (draftRef.current.startsWith(prefix)) {
      updateDraft(draftRef.current.slice(prefix.length).trimStart());
    }
    setBackfillChip(null);
  }

  async function send(message: string) {
    const trimmed = message.trim();
    if (!trimmed || sending) return;

    const entryId = makeId();
    const startedAt = Date.now();
    stickToBottom.current = true;
    setSending(true);
    setSendError(null);
    setFailedMessage(null);
    setQuotaBlocked(false);
    setPending({ id: entryId, text: trimmed });
    updateDraft('');

    try {
      const response = await postTurn(trimmed, activeConversationId);

      // 回复太快也把「思考中」显示满 1 秒
      const remain = MIN_THINKING_MS - (Date.now() - startedAt);
      if (remain > 0) {
        await new Promise((resolve) => setTimeout(resolve, remain));
      }

      loadedConversation.current = response.conversation_id;
      writeConversationId(response.conversation_id);
      onConversationChange?.(response.conversation_id);
      setEntries((prev) => [
        ...prev,
        {
          id: entryId,
          user: trimmed,
          response,
          extraAssessments: [],
          assessmentNotices: [],
          assessmentError: null,
          lowData:
            response.assessment_lookup?.status === 'insufficient'
              ? response.assessment_lookup.missing
              : null,
        },
      ]);
      setBackfillChip((chip) => {
        if (!chip) return null;
        // 只有真的补到目标日才收起 chip；发别的话时保留，别让提示悄悄消失
        if (response.card?.kind === 'workout' && response.card.date === chip.target_date) {
          return null;
        }
        return chip;
      });
      setPending(null);
    } catch (error) {
      // 失败时文字不丢：输入框还空着才放回去，别盖掉用户新打的字
      setPending(null);
      if (!draftRef.current.trim()) updateDraft(trimmed);
      setFailedMessage(trimmed);
      setSendError(error instanceof Error ? error.message : '发送失败，请重试');
      setQuotaBlocked(error instanceof ApiError && (error.status === 402 || error.status === 403));
    } finally {
      setSending(false);
    }
  }

  async function assess(sessionId: string) {
    if (assessingSessionId) return;
    setAssessingSessionId(sessionId);

    try {
      const result = await postAssessment(sessionId);
      setEntries((prev) =>
        prev.map((entry) => {
          const card = entry.response.card;
          if (!card || card.kind !== 'workout' || card.session_id !== sessionId) return entry;
          if (result.lookup_status === 'insufficient') {
            return { ...entry, lowData: result.missing, assessmentError: null };
          }
          return {
            ...entry,
            extraAssessments: result.card
              ? [...entry.extraAssessments, result.card]
              : entry.extraAssessments,
            assessmentNotices: [...entry.assessmentNotices, ...result.notices],
            assessmentError: result.card ? null : (result.notices[0] ?? '没有生成评估'),
          };
        }),
      );
    } catch (error) {
      setEntries((prev) =>
        prev.map((entry) => {
          const card = entry.response.card;
          if (!card || card.kind !== 'workout' || card.session_id !== sessionId) return entry;
          return {
            ...entry,
            assessmentError: error instanceof Error ? error.message : '评估失败，请重试',
          };
        }),
      );
    } finally {
      setAssessingSessionId(null);
    }
  }

  return (
    <>
      <div className="body page-body chat-page" ref={bodyRef} onScroll={handleScroll}>
        <VerifyEmailBanner />
        <Reveal open={Boolean(nudge && !nudgeDone)}>
          {nudge ? (
            <div className="strip" role="status">
              <p>{nudge.message}</p>
              {nudge.type === '补全' ? (
                <button type="button" disabled={nudgeBusy} onClick={() => void handleNudge('补全')}>
                  补上
                  <ChevronRightIcon />
                </button>
              ) : null}
              <button
                type="button"
                disabled={nudgeBusy}
                onClick={() => void handleNudge('忽略')}
              >
                {nudge.type === '补全' ? '忽略' : '知道了'}
              </button>
            </div>
          ) : null}
        </Reveal>

        {entries.length === 0 && !completeId ? (
          <div className="chat-empty">
            <div className="chat-hero">
              <span className="chat-hero__badge">KNOW-FIT · 训练助手</span>
              <h1 className="chat-hero__title">
                练明白，
                <br />
                再练狠一点。
              </h1>
              <p className="agent-text">
                今天练了什么？直接说就行
                <span className="chat-hero__example">
                  比如「<strong>杠铃卧推 70kg×8 四组</strong>」。
                </span>
                <br />
                动作怎么练、要不要加重量，也能直接问我。
              </p>
            </div>
            <div className="chat-quick">
              <p className="chat-quick__label">从这些开始</p>
              <div className="chips">
                {QUICK_ASKS.map((label) => (
                  <button
                    key={label}
                    type="button"
                    className="chip"
                    onClick={() => void send(label)}
                    disabled={sending}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : null}

        {entries.map((entry) => {
          const card = entry.response.card;
          const sessionId = card?.kind === 'workout' ? card.session_id : null;
          // 历史轮不重放补记提示；提示只对刚发生的记录出现
          const backfill = entry.fromHistory ? null : entry.response.backfill;
          const showBackfill = backfill && !hiddenBackfills.includes(backfill.nudge_id);
          return (
            <div key={entry.id} className="turn">
              <div className="msg-user">
                <p>{entry.user}</p>
              </div>

              {card ? (
                <CardView
                  card={card}
                  onAssess={assess}
                  assessingSessionId={assessingSessionId}
                  onComplete={(id) => setParams({ complete: id })}
                  onQuickAsk={(message) => void send(message)}
                />
              ) : null}

              {backfill ? (
                <Reveal open={Boolean(showBackfill)}>
                  <BackfillPromptView
                    prompt={backfill}
                    busy={backfillBusy === backfill.nudge_id}
                    onAction={(action) => void handleBackfill(backfill, action)}
                  />
                </Reveal>
              ) : null}

              {entry.lowData ? (
                <LowDataCard
                  missing={entry.lowData}
                  onComplete={sessionId ? () => setParams({ complete: sessionId }) : undefined}
                />
              ) : null}

              {entry.response.assessment ? (
                <AssessmentCardView card={entry.response.assessment} />
              ) : null}

              {entry.extraAssessments.map((assessment) => (
                <AssessmentCardView key={assessment.assessment_id} card={assessment} />
              ))}

              {entry.response.notices.map((notice, i) => (
                <p key={`turn-notice-${i}`} className="notice">
                  {notice}
                </p>
              ))}

              {entry.assessmentNotices.map((notice, i) => (
                <p key={`assess-notice-${i}`} className="notice">
                  {notice}
                </p>
              ))}

              {entry.assessmentError ? (
                <p className="error-text" role="alert">
                  {entry.assessmentError}
                </p>
              ) : null}
            </div>
          );
        })}

        {pending ? (
          <div className="turn">
            <div className="msg-user">
              <p>{pending.text}</p>
            </div>
            <ThinkingIndicator />
          </div>
        ) : null}

        {completeId ? (
          <CompletionPanel sessionId={completeId} onDone={() => setParams({})} />
        ) : null}

        <Reveal open={Boolean(sendError)}>
          {sendError ? (
            <div className="error-bar" role="alert">
              <span>{sendError}</span>
              {failedMessage && !quotaBlocked ? (
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => void send(failedMessage)}
                  disabled={sending}
                >
                  重试
                </button>
              ) : null}
              {quotaBlocked ? (
                <Link to="/settings" className="btn btn--ghost btn--sm">
                  去设置
                </Link>
              ) : null}
            </div>
          ) : null}
        </Reveal>
      </div>

      {active ? (
        <Composer
          value={draft}
          onChange={updateDraft}
          onSend={() => void send(draft)}
          sending={sending}
          inputRef={inputRef}
          hint={
            backfillChip ? (
              <div className="composer-chip">
                <span>
                  补记 {formatRelativeDay(backfillChip.target_date)}
                  {backfillChip.split_label ? ` · ${backfillChip.split_label}` : ''}
                </span>
                <button type="button" onClick={cancelBackfill}>
                  取消
                </button>
              </div>
            ) : undefined
          }
        />
      ) : null}
    </>
  );
}
