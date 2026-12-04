/**
 * OTools 桌宠场景管理器。
 *
 * 上游 3D 引擎的默认状态就是「键盘场景」（猫看键盘 / 跟着键鼠动作）。
 * 这里把它和插件原创场景统一成可切换的场景列表，接入引擎的 SceneExtension。
 * 新增场景只需在 constructor 里 register 一个 SceneExtension + 切入/切出回调，
 * 引擎侧、Panel 侧、右键菜单侧都不用再改分支。
 *
 * 空闲轮换：主人长时间不操作时，在「键盘以外」的场景之间随机切换；
 * 一旦真实键鼠输入立刻回到键盘场景（让猫看起来是在陪你用电脑）。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';
import { CupPushScene } from './cupPushScene';
import { YarnScene } from './yarnScene';
import { MouseChaseScene } from './mouseChaseScene';
import { FreeRoamScene } from './freeRoamScene';
import { FishingScene } from './fishingScene';
import { SkiScene } from './skiScene';
import { SoccerScene } from './soccerScene';
import { SleepScene } from './sleepScene';
import { LaserScene } from './laserScene';
import { TreeClimbScene } from './treeClimbScene';

export type SceneId = 'keyboard' | 'cupPush' | 'yarn' | 'mouse' | 'free' | 'fishing' | 'ski' | 'soccer' | 'sleep' | 'laser' | 'treeClimb';

/** 空闲多久开始自动轮换（秒）。 */
const AUTO_IDLE_SEC = 12;
/** 两次自动轮换之间的最短间隔（秒）。 */
const AUTO_INTERVAL_SEC = 9;

interface RegisteredScene {
  id: SceneId;
  label: string;
  extension: SceneExtension | null;
  setEnabled?: (on: boolean) => void;
  isEnabled?: () => boolean;
}

function normalize(value: unknown): SceneId | null {
  if (value === 'keyboard' || value === 'default') return 'keyboard';
  if (value === 'cupPush' || value === 'cup' || value === 'cup-push') return 'cupPush';
  if (value === 'yarn' || value === 'yarnBall' || value === 'wool') return 'yarn';
  if (value === 'mouse' || value === 'mice' || value === 'chase') return 'mouse';
  if (value === 'free' || value === 'freeRoam' || value === 'roam' || value === 'walk') return 'free';
  if (value === 'fishing' || value === 'fish' || value === 'angler') return 'fishing';
  if (value === 'ski' || value === 'skiing' || value === 'snow') return 'ski';
  if (value === 'soccer' || value === 'football' || value === 'ball') return 'soccer';
  if (value === 'sleep' || value === 'nest' || value === 'nap' || value === 'sleepy') return 'sleep';
  if (value === 'laser' || value === 'pointer' || value === 'reddot' || value === 'red-dot') return 'laser';
  if (value === 'treeClimb' || value === 'tree' || value === 'climb' || value === 'climbTree') return 'treeClimb';
  return null;
}

export class SceneManager implements SceneExtension {
  private readonly scenes = new Map<SceneId, RegisteredScene>();
  private current: SceneId = 'keyboard';
  private autoMode = true;
  private lastAutoInputTick = -1;
  private nextAutoAt = AUTO_IDLE_SEC;
  private lastAutoScene: SceneId | null = null;
  /** 手动切场景后给一段「不被自动轮换抢走」的观察期。 */
  private manualHold = false;
  /** 贴边收缩时完全停掉场景：道具不该出现在只露眼睛和爪子的画面里。 */
  private suppressed = false;
  /** 最近一帧的场景上下文：切走场景时用它把借用的引擎状态还回去。 */
  private lastCtx: SceneExtensionContext | null = null;
  /** 互动场景要往足球场景里塞「幽灵猫」，留个实例引用。 */
  private soccer: SoccerScene | null = null;

  constructor() {
    const cupPush = new CupPushScene();
    const yarn = new YarnScene();
    const mouse = new MouseChaseScene();
    const free = new FreeRoamScene();
    const fishing = new FishingScene();
    const ski = new SkiScene();
    const soccer = new SoccerScene();
    this.soccer = soccer;
    const sleep = new SleepScene();
    const laser = new LaserScene();
    const treeClimb = new TreeClimbScene();
    this.register({ id: 'keyboard', label: '键盘场景', extension: null });
    this.register({
      id: 'cupPush',
      label: '偷推杯子',
      extension: cupPush,
      setEnabled: (on) => cupPush.setEnabled(on),
      isEnabled: () => cupPush.isEnabled(),
    });
    this.register({
      id: 'yarn',
      label: '玩毛线球',
      extension: yarn,
      setEnabled: (on) => yarn.setEnabled(on),
      isEnabled: () => yarn.isEnabled(),
    });
    this.register({
      id: 'mouse',
      label: '捉老鼠',
      extension: mouse,
      setEnabled: (on) => mouse.setEnabled(on),
      isEnabled: () => mouse.isEnabled(),
    });
    this.register({
      id: 'free',
      label: '自由跑动',
      extension: free,
      setEnabled: (on) => free.setEnabled(on),
      isEnabled: () => free.isEnabled(),
    });
    this.register({
      id: 'fishing',
      label: '钓鱼',
      extension: fishing,
      setEnabled: (on) => fishing.setEnabled(on),
      isEnabled: () => fishing.isEnabled(),
    });
    this.register({
      id: 'ski',
      label: '滑雪',
      extension: ski,
      setEnabled: (on) => ski.setEnabled(on),
      isEnabled: () => ski.isEnabled(),
    });
    this.register({
      id: 'soccer',
      label: '一起踢球',
      extension: soccer,
      setEnabled: (on) => soccer.setEnabled(on),
      isEnabled: () => soccer.isEnabled(),
    });
    this.register({
      id: 'sleep',
      label: '猫窝睡觉',
      extension: sleep,
      setEnabled: (on) => sleep.setEnabled(on),
      isEnabled: () => sleep.isEnabled(),
    });
    this.register({
      id: 'laser',
      label: '追激光笔',
      extension: laser,
      setEnabled: (on) => laser.setEnabled(on),
      isEnabled: () => laser.isEnabled(),
    });
    this.register({
      id: 'treeClimb',
      label: '爬树',
      extension: treeClimb,
      setEnabled: (on) => treeClimb.setEnabled(on),
      isEnabled: () => treeClimb.isEnabled(),
    });
  }

  private register(scene: RegisteredScene): void {
    if (this.scenes.has(scene.id)) return;
    this.scenes.set(scene.id, scene);
    this.syncEnabled();
  }

  /**
   * 让当前场景把借用的引擎状态（睡眠姿态、homePos 等）还回去。
   * 必须在改 `current` 之前调用，否则拿到的已经是新场景。
   */
  private deactivateCurrent(): void {
    const ctx = this.lastCtx;
    if (!ctx) return;
    this.scenes.get(this.current)?.extension?.deactivate?.(ctx);
  }

  /** 统一的场景道具可见性开关：只有当前场景、且没被贴边抑制时才启用。 */
  private syncEnabled(): void {
    for (const scene of this.scenes.values()) {
      scene.setEnabled?.(scene.id === this.current && !this.suppressed);
    }
  }

  /** 贴边收缩期间暂停场景（含自动轮换），恢复后沿用原场景。 */
  public setSuppressed(on: boolean): void {
    const next = Boolean(on);
    if (this.suppressed === next) return;
    if (next) this.deactivateCurrent();
    this.suppressed = next;
    this.syncEnabled();
  }

  /** 互动场景：把被收起的成员猫交给足球场景渲染成幽灵猫。 */
  public setGhosts(list: Array<{ id: string; color?: string }>): void {
    this.soccer?.setLocalGhosts(list);
  }

  public currentScene(): SceneId {
    return this.current;
  }

  public listScenes(): Array<{ id: SceneId; label: string; active: boolean }> {
    return Array.from(this.scenes.values(), (scene) => ({
      id: scene.id,
      label: scene.label,
      active: scene.id === this.current,
    }));
  }

  public isAutoMode(): boolean {
    return this.autoMode;
  }

  /** 自动轮换开关；开启时重新排期，避免刚开就切。 */
  public setAutoMode(on: boolean, idleSec = 0): void {
    this.autoMode = Boolean(on);
    this.nextAutoAt = idleSec + AUTO_IDLE_SEC;
    if (!this.autoMode && this.current !== 'keyboard') this.switchScene('keyboard');
  }

  /** 切换场景；未知场景名原样忽略，返回切换后的实际场景。 */
  public switchScene(value: unknown): SceneId {
    const id = normalize(value);
    if (!id || !this.scenes.has(id) || id === this.current) return this.current;
    this.deactivateCurrent();
    this.current = id;
    this.syncEnabled();
    this.manualHold = true;
    return this.current;
  }

  /** 点同一个场景再点一次时回到键盘场景，方便 Panel / 右键菜单当开关用。 */
  public toggleScene(value: unknown): SceneId {
    const id = normalize(value);
    if (!id) return this.current;
    return this.switchScene(this.current === id ? 'keyboard' : id);
  }

  public step(ctx: SceneExtensionContext): void {
    this.lastCtx = ctx;
    if (this.suppressed) return;
    if (this.autoMode) this.stepAuto(ctx);
    this.scenes.get(this.current)?.extension?.step(ctx);
  }

  /** 空闲轮换逻辑：主人回来 → 回键盘；长时间空闲 → 随机换个非键盘场景。 */
  private stepAuto(ctx: SceneExtensionContext): void {
    // 自由跑动 / 钓鱼 / 滑雪 / 踢球 / 爬树是显式长场景：主人回来不由自动轮换把场景切走。
    if (this.current === 'free' || this.current === 'fishing'
      || this.current === 'ski' || this.current === 'soccer' || this.current === 'treeClimb') return;
    if (this.manualHold) {
      this.manualHold = false;
      this.nextAutoAt = ctx.idleSec + AUTO_IDLE_SEC;
      return;
    }
    const inputHappened = this.lastAutoInputTick >= 0 && ctx.inputTick !== this.lastAutoInputTick;
    this.lastAutoInputTick = ctx.inputTick;
    if (inputHappened) {
      // 主人回来了，立刻回键盘场景，让猫像是在陪你操作。
      if (this.current !== 'keyboard') {
        this.deactivateCurrent();
        this.current = 'keyboard';
        this.syncEnabled();
      }
      this.nextAutoAt = ctx.idleSec + AUTO_IDLE_SEC;
      this.lastAutoScene = null;
      return;
    }
    if (ctx.idleSec < this.nextAutoAt) return;

    // 自由跑动会带窗口逛、钓鱼滑雪踢球爬树都是长场景，不进空闲随机轮换，只手动开启。
    const others = Array.from(this.scenes.values())
      .filter((scene) => scene.id !== 'keyboard' && scene.id !== 'free'
        && scene.id !== 'fishing' && scene.id !== 'ski' && scene.id !== 'soccer'
        && scene.id !== 'treeClimb');
    if (!others.length) return;
    // 避免连续两次切到同一个场景。
    const choices = others.length > 1 && this.lastAutoScene
      ? others.filter((scene) => scene.id !== this.lastAutoScene)
      : others;
    const picked = choices[Math.floor(Math.random() * choices.length)];
    this.deactivateCurrent();
    this.current = picked.id;
    this.syncEnabled();
    this.lastAutoScene = picked.id;
    this.nextAutoAt = ctx.idleSec + AUTO_INTERVAL_SEC;
  }

  public pawTarget(side: 'L' | 'R'): THREE.Vector3 | null {
    if (this.suppressed) return null;
    return this.scenes.get(this.current)?.extension?.pawTarget?.(side) ?? null;
  }

  public gazeTarget(): THREE.Vector3 | null {
    if (this.suppressed) return null;
    return this.scenes.get(this.current)?.extension?.gazeTarget?.() ?? null;
  }

  public active(): boolean {
    if (this.suppressed) return false;
    return Boolean(this.scenes.get(this.current)?.extension?.active?.());
  }

  /** 当前场景是否要隐藏上游键鼠（推杯子/玩毛线球场景会换成自己的桌面）。 */
  public hideDesk(): boolean {
    if (this.suppressed) return false;
    return Boolean(this.scenes.get(this.current)?.extension?.hideDesk?.());
  }

  public dispose(): void {
    for (const scene of this.scenes.values()) scene.extension?.dispose?.();
    this.scenes.clear();
  }
}
