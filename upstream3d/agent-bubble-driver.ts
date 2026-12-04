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
  state: string;
  title: string;
  detail: string;
  ts: number;
}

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
}

export interface BubbleDriver {
  /** 用最新 statuses 快照刷新气泡（前端轮询 kuro_state 后调用）。 */
  sync(statuses: NativeStatus[]): void;
  /** 用户真实输入时通知上游，避免虚拟打字打架。 */
  notifyRealUserInput(): void;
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
  const controller = new AgentCompanionController({
    bubbleEl: opts.bubbleEl,
    getTarget: () => (opts.getTarget() || null) as AgentCompanionTarget | null,
    is3DTarget: () => Boolean(opts.is3D()),
    allowSound: () => Boolean(opts.allowSound()),
    isTypingBlocked: () => Boolean(opts.isTypingBlocked?.()),
    onLayoutChange: () => {
      const el = opts.bubbleEl;
      if (!el) return;
      const anchor = computeAgentBubbleAnchor({
        stageHeight: opts.stageHeight(),
        peekEdge: 'none',
        is3D: Boolean(opts.is3D()),
        keyboardLayout: opts.keyboardLayout?.() || '65',
        headphonesOn: Boolean(opts.headphonesOn?.()),
        catBreed: opts.catBreed?.() || 'black',
      });
      el.style.setProperty('--agent-bubble-bottom', `${anchor.desiredBottomPx}px`);
    },
  });

  // 上游用 (session|source) 做会话 key；native 的 id 形如 "AI:<conversation>"。
  // 拆出纯会话 id 和 agent 名，交给上游原版的 resolveDisplayLabel 规则处理。
  let lastSnapshot = new Map<string, NativeStatus>();

  return {
    sync(statuses) {
      const next = new Map<string, NativeStatus>();
      for (const s of statuses || []) {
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
        const text = [s.title, s.detail].filter(Boolean).join(' · ').slice(0, 72);
        controller.handleEvent({
          kind: 'status',
          status: normalizeState(String(s.state || 'working')),
          source: String(s.agent || 'AI'),
          session: sessionKey(key),
          text,
          ts: Number(s.ts) || Date.now(),
        } as AgentCompanionEvent);
      }
    },
    notifyRealUserInput() {
      controller.notifyRealUserInput();
    },
    dispose() {
      controller.dispose();
    },
  };
}
