/**
 * OTools 适配层：把上游 KuroCat 原版 AgentCompanionController 接到插件的状态服务。
 *
 * 气泡的 DOM、样式、分组、TTL、动作、虚拟打字全部是上游原版（agentCompanion.ts），
 * 这里只做两件事：
 *   1. 把 native 状态服务的 statuses 快照翻译成上游的 AgentCompanionEvent；
 *   2. 提供 AgentCompanionTarget（driver 已有的 mood / keyDown 动作）。
 */
import {
  AgentCompanionController,
  computeAgentBubbleAnchor,
  type AgentCompanionEvent,
  type AgentCompanionTarget,
} from './agentCompanion';

/** native kuro_state.statuses 里的一条（status.rs::AgentStatus）。 */
export interface NativeStatus {
  id: string;
  agent: string;
  /** 当前会话选中的模型（YoYoCode webhook model_id）。 */
  model?: string;
  /** 原始动作名（thinking / tool_call / turn_complete …）。 */
  event?: string;
  state: string;
  title: string;
  detail: string;
  ts: number;
}

/** 动作事件名 → 简短中文，气泡上直接显示「现在在做什么」。 */
const ACTION_LABEL: Record<string, string> = {
  thinking: '思考',
  tool_call: '工具',
  turn_complete: '完成',
  turn_retrying: '重试',
  permission_request: '授权',
  permission_resolved: '授权完成',
  question_request: '提问',
  session_started: '开工',
  error: '出错',
  user_prompt_sent: '接收任务',
};

export interface BubbleDriverOptions {
  bubbleEl: HTMLDivElement | null;
  /** 3D driver 或大肥鱼 driver，提供 mood / keyDown 等动作。 */
  getTarget: () => any;
  is3D: () => boolean;
  allowSound: () => boolean;
  isTypingBlocked?: () => boolean;
  stageHeight: () => number;
  keyboardLayout?: () => string;
  headphonesOn?: () => boolean;
  catBreed?: () => string;
  /** 贴边收缩时上游气泡锚点会换到猫头位置。 */
  peekEdge?: () => 'none' | 'left' | 'right';
  /** 气泡从无到有时调用（用于把本猫窗提到其它猫窗之上，避免气泡被盖住）。 */
  onBubbleAppear?: () => void;
}

export interface BubbleDriver {
  /** 用最新 statuses 快照刷新气泡（前端轮询 kuro_state 后调用）。 */
  sync(statuses: NativeStatus[] | { statuses?: NativeStatus[] }): void;
  /** 用户真实输入时通知上游，避免虚拟打字打架。 */
  notifyRealUserInput(): void;
  /** 贴边模式切换后重算气泡锚点。 */
  relayout(): void;
  dispose(): void;
}

/** native state 字符串 → 上游 AgentStatusKind。 */
function normalizeState(state: string): string {
  switch (state) {
    case 'thinking':
    case 'working':
    case 'waiting':
    case 'done':
    case 'error':
      return state;
    default:
      return 'working';
  }
}

export function installAgentBubble(opts: BubbleDriverOptions): BubbleDriver {
  const relayout = () => {
    const el = opts.bubbleEl;
    if (!el) return;
    const peekEdge = opts.peekEdge?.() || 'none';
    const anchor = computeAgentBubbleAnchor({
      stageHeight: opts.stageHeight(),
      peekEdge,
      is3D: Boolean(opts.is3D()),
      keyboardLayout: opts.keyboardLayout?.() || '65',
      headphonesOn: Boolean(opts.headphonesOn?.()),
      catBreed: opts.catBreed?.() || 'black',
    });
    el.style.setProperty('--agent-bubble-bottom', `${anchor.desiredBottomPx}px`);
    // CSS 用 [data-peek] 决定气泡横向对齐：贴边时猫头在窗口右/左缘，气泡必须
    // 跟着靠边（否则仍是默认居中，和猫头错位）。贴边姿态一变就要重新打标。
    el.setAttribute('data-peek', peekEdge === 'left' || peekEdge === 'right' ? peekEdge : 'none');
  };

  const controller = new AgentCompanionController({
    bubbleEl: opts.bubbleEl,
    getTarget: () => (opts.getTarget() || null) as AgentCompanionTarget | null,
    is3DTarget: () => Boolean(opts.is3D()),
    allowSound: () => Boolean(opts.allowSound()),
    isTypingBlocked: () => Boolean(opts.isTypingBlocked?.()),
    onLayoutChange: relayout,
  });

  // 气泡从无到有时把本猫窗提到最前：气泡只归一只猫显示，但所有猫窗都浮在
  // 同一层且彼此重叠，后创建的猫窗会盖住气泡所在窗口。用 DOM 观察 hidden class
  // 而不是改上游控制器，保持渲染逻辑原样（class 变化在 renderGroupedBubbles 里）。
  if (opts.onBubbleAppear && typeof MutationObserver !== 'undefined' && opts.bubbleEl) {
    let wasHidden = opts.bubbleEl.classList.contains('hidden');
    new MutationObserver(() => {
      const hidden = opts.bubbleEl?.classList.contains('hidden') ?? true;
      if (wasHidden && !hidden) opts.onBubbleAppear?.();
      wasHidden = hidden;
    }).observe(opts.bubbleEl, { attributes: true, attributeFilter: ['class'] });
  }

  // 上游用 (session|source) 做会话 key；native 的 id 形如 "AI:<conversation>"。
  // 拆出纯会话 id 和 agent 名，交给上游原版的 resolveDisplayLabel 规则处理。
  let lastSnapshot = new Map<string, NativeStatus>();

  return {
    sync(statuses) {
      const next = new Map<string, NativeStatus>();
      // 兼容两种入参：直接传数组，或传 native status::snapshot() 的包装对象。
      const list = Array.isArray(statuses)
        ? statuses
        : ((statuses as { statuses?: NativeStatus[] } | null)?.statuses || []);
      for (const s of list || []) {
        if (!s || typeof s !== 'object') continue;
        const key = String(s.id || s.agent || 'AI');
        next.set(key, s);
      }

      // session key 用 dsh: 前缀：上游 resolveDisplayLabel 明确把 dsh: 识别为不透明
      // id，于是显示名回退到 source（native 的 agent 名），气泡上是「Claude Code」而不是裸会话号。
      const sessionKey = (raw: string) => `dsh:${raw}`;

      // 已消失的会话：上游没有批量清接口，发一条空 text 的 bubble 事件隐藏它。
      for (const [key, old] of lastSnapshot) {
        if (!next.has(key)) {
          controller.handleEvent({
            kind: 'bubble',
            source: old.agent || 'AI',
            session: sessionKey(key),
            text: '',
            ts: Date.now(),
          } as AgentCompanionEvent);
        }
      }
      lastSnapshot = next;

      for (const [key, s] of next) {
        // 气泡正文：动作 · 状态标题 · 细节；模型单独作为 source 的一部分显示在标签后，
        // 让「Claude Code · claude-sonnet-4」这类信息一眼可见（上游原版 label 规则）。
        const action = s.event ? ACTION_LABEL[s.event] || s.event : '';
        // 动作标签和 title 同义时（如 tool_call +「调用工具」）只留一个，避免气泡过长。
        const title = action && s.title && s.title.includes(action) ? '' : s.title;
        const body = [action, title, s.detail].filter(Boolean).join(' · ').slice(0, 72);
        const text = body;
        const agent = String(s.agent || 'AI');
        // dsh: 前缀的 session 被上游判为不透明 id → displayLabel 回退到 source；
        // 把模型拼进 source，气泡标签就显示「Claude Code · claude-sonnet-4」。
        const source = s.model ? `${agent} · ${s.model}` : agent;
        controller.handleEvent({
          kind: 'status',
          status: normalizeState(String(s.state || 'working')),
          source,
          session: sessionKey(key),
          text,
          ts: Number(s.ts) || Date.now(),
        } as AgentCompanionEvent);
      }
    },
    notifyRealUserInput() {
      controller.notifyRealUserInput();
    },
    relayout,
    dispose() {
      controller.dispose();
    },
  };
}
