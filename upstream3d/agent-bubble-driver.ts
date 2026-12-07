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
  /** 箭头要指向的猫头横向位置（窗口 CSS 像素），由各页面按姿态提供。 */
  arrowX?: () => number;
}

export interface BubbleDriver {
  /** 用最新 statuses 快照刷新气泡（前端轮询 kuro_state 后调用）。 */
  sync(statuses: NativeStatus[] | { statuses?: NativeStatus[] }): void;
  /**
   * 报数气泡：复用编程伴侣成功状态气泡，正文就是简单「报数N」。
   * 传空字符串即清除。
   */
  say(text: string, ttlMs?: number): void;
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
    const isPeek = peekEdge === 'left' || peekEdge === 'right';
    // 贴边猫是水平侧趴在屏幕右缘、头朝外：气泡放到猫身「左侧」并与猫齐平，
    // 不再吊在猫头正上方（左上方）。做法是把底锚下移约一个猫头的高度，让气泡
    // 从猫头顶上方落到猫头侧面；箭头改由 CSS 在气泡右侧横向指向猫。
    const stageH = Math.max(1, opts.stageHeight());
    const isDafeiyu = opts.catBreed === 'dafeiyu';
    let bottom = anchor.desiredBottomPx;
    if (isPeek) bottom = Math.max(6, bottom - Math.round(stageH * (isDafeiyu ? 0.10 : 0.09)));
    el.style.setProperty('--agent-bubble-bottom', `${bottom}px`);
    // CSS 用 [data-peek] 决定气泡横向对齐与箭头方向。贴边姿态一变就要重新打标。
    el.setAttribute('data-peek', isPeek ? peekEdge : 'none');
    // 页面给的是窗口内 CSS 坐标的猫头中心。贴边窗口大半伸出屏幕右缘，必须按
    // 猫头位置锚定（不能用窗口右缘，会被裁到屏外）。
    const targetX = Number(opts.arrowX?.());
    if (isPeek && Number.isFinite(targetX) && targetX > 0 && window.innerWidth > 0) {
      // 气泡整体落在猫的左侧/右侧，右/左缘离猫头 10px，给横向箭头留指向空间。
      if (peekEdge === 'right') {
        el.style.left = 'auto';
        el.style.right = `${Math.round(Math.max(8, window.innerWidth - targetX + 10))}px`;
      } else {
        el.style.right = 'auto';
        el.style.left = `${Math.round(Math.max(8, targetX + 10))}px`;
      }
      el.style.transform = 'none';
    } else {
      el.style.left = '';
      el.style.right = '';
      el.style.transform = '';
    }
    if (!isPeek && Number.isFinite(targetX) && targetX > 0) {
      // 常态气泡仍用底部箭头指向猫头；贴边改横向箭头，无需这个变量。
      const rect = el.getBoundingClientRect();
      const localX = Math.max(8, Math.min(rect.width - 8, targetX - rect.left));
      el.style.setProperty('--agent-bubble-arrow-x', `${Math.round(localX)}px`);
    }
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
  // 报数气泡的单调递增时间戳：上游按 session 丢弃乱序事件，不能用 Date.now() 直接比较。
  let countTs = 0;
  // 上一次报数占用的 session key。上游没有批量清接口，换数字前要隐藏旧气泡，
  // 否则上一只猫报的数会残留到下一只。
  let countSessions: string[] = [];

  const clearCountSessions = () => {
    for (const session of countSessions) {
      countTs += 1;
      controller.handleEvent({
        kind: 'status',
        status: 'idle',
        session,
        text: '',
        ts: countTs,
      } as AgentCompanionEvent);
    }
    countSessions = [];
  };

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
        // 气泡正文：native 的 detail 已按「具体动作 · 会话名 · fields」拼好并限长；
        // agent/model 在 source 里显示、动作语气在 tone 里体现，这里不再把 action/title
        // 重复拼一遍——否则 7.5px 字号下 2 行放不下、关键信息被 CSS 省略号截断。
        const body = String(s.detail || s.title || '').slice(0, 68);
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
    say(text, ttlMs = 900) {
      clearCountSessions();
      const number = Math.floor(Number(text));
      if (!text || !Number.isFinite(number) || number < 1) return;
      const value = Math.max(1, Math.min(99, number));
      const ttl = Math.max(1200, Math.min(300_000, ttlMs));
      const baseTs = Math.max(countTs + 1, Date.now());
      countTs = baseTs;
      const session = `dsh:count-${baseTs}`;
      countSessions.push(session);
      // 用户要求文案就是简单「报数N」：不拼完成文案、不做分组计数。
      // 不传 source：dsh: session 被上游判为不透明 id，标签回退成 'AI'，
      // 渲染时 hasLabel=false，最终就是「✅ 报数N」。
      controller.handleEvent({
        kind: 'status',
        status: 'done',
        session,
        text: `报数${value}`,
        silentDemo: true,
        sound: false,
        ttlMs: ttl,
        ts: baseTs,
      } as AgentCompanionEvent);
      // 气泡宽度随数字变化，渲染后重算贴边定位与箭头，保证始终贴猫头、在屏内。
      relayout();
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
