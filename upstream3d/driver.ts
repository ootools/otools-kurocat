/**
 * OTools 桌宠 3D 驱动：直接调用上游 catEngine3d.ts 的真实渲染引擎，
 *  skin 用上游 builtinCats.ts，键盘/输入/设置由 OTools 宿主提供。
 *
 * 这个模块只负责「把宿主事件翻译成引擎 API」，不重写任何 3D 绘制逻辑。
 */
import { KuroCatEngine3D, type CollarColorId } from './catEngine3d';
import type { CatSkinConfig } from './catSkins';
import { BUILTIN_WEB_CATS } from './builtinCats';
import type { KeyboardLayoutId } from './keyboardLayout';
import type { KeyboardOrientation, TailKeyMode } from './tailKeyTypes';
import type { HandoverStageHost } from './stubs/handoverStage';
import type { SnackKind, TreatFlavor } from './treatTypes';
import type { PeekEdge } from './catEngine';
import { SceneManager, type SceneId } from './sceneManager';
import { catAudio } from './audio';
export type { SceneId } from './sceneManager';

type SkinPatch = {
  id?: string;
  name?: string;
  palette?: Record<string, string>;
  pattern?: { kind?: string; color?: string };
  face?: Record<string, string>;
  accessory?: string;
};

const ID_MAP: Record<string, string> = {
  'builtin-black': 'black',
  'builtin-ragdoll': 'ragdoll',
  'builtin-orange': 'orange-tabby',
  'builtin-calico': 'calico',
  'builtin-tuxedo': 'tuxedo',
  'builtin-siamese': 'siamese',
  'builtin-dafeiyu': 'dafeiyu',
};

function hex(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}

/**
 * 把 OTools store 的猫对象映射为上游 CatSkinConfig。
 *
 * 内置猫必须保留上游的 skin.id（如 dafeiyu / orange-tabby）：上游引擎用
 * `skin.id === 'dafeiyu'` 判定专属渲染分支（不挂名字牌、不出皇冠、专属隐私
 * 提示等）。之前把 id 覆写成插件的 'builtin-dafeiyu'，这些分支全部失效，
 * 大肥鱼被当成普通蓝猫渲染并挂着 Kuro 鱼牌。只有自建猫才用自身 id。
 */
export function resolveSkin(cat: SkinPatch | null): CatSkinConfig {
  const builtinId = ID_MAP[cat?.id || ''];
  const isBuiltin = Boolean(builtinId);
  const skinId = builtinId || 'black';
  const base = BUILTIN_WEB_CATS.find((item) => item.id === skinId) || BUILTIN_WEB_CATS[0];
  if (!isBuiltin && !cat?.palette) return { ...base };
  const p = cat?.palette || {};
  return {
    ...base,
    // 内置猫用上游 id 保住专属渲染分支；自建猫用自身 id 区分。
    id: isBuiltin ? base.id : (cat?.id || base.id),
    name: cat?.name || base.name,
    furColor: hex(p.body, base.furColor),
    furSecondaryColor: hex(p.belly, base.furSecondaryColor),
    eyeColorTop: hex(p.eye, base.eyeColorTop),
    eyeColorBottom: hex(p.eye, base.eyeColorBottom || base.eyeColorTop),
    noseColor: hex(p.nose, base.noseColor),
    whiskerColor: base.whiskerColor,
  };
}

export interface Pet3DSettings {
  scale?: number;
  keyboardLayout?: KeyboardLayoutId;
  keyboardOrientation?: KeyboardOrientation;
  collarColor?: CollarColorId;
  headphone?: string;
  nameTag?: boolean;
  nameTagText?: string;
  nameTagMaterial?: string;
  tailMode?: TailKeyMode;
  eyeGaze?: 'screen' | 'window';
  privacyGuard?: boolean;
  fpsCap?: number;
  switchAnimation?: boolean;
  sound?: boolean;
  muted?: boolean;
  volume?: number;
  typingSound?: boolean;
  idlePurr?: boolean;
}

export class Pet3DDriver {
  private readonly engine: KuroCatEngine3D;
  private readonly scenes = new SceneManager();
  private settings: Pet3DSettings = {};
  private cat: SkinPatch | null = null;
  /** 窗口是否真的显示着：隐藏/关闭的猫不应发出任何声音。 */
  private audioVisible = true;

  constructor(canvas: HTMLCanvasElement, host?: HandoverStageHost) {
    this.engine = new KuroCatEngine3D(canvas, { embedded: true, stageHost: host });
    this.engine.setSceneExtension(this.scenes);
    this.engine.setCatSkin(resolveSkin(null));
    this.engine.start();
  }

  public resize(): void {
    this.engine.resize();
  }

  public applySettings(settings: Pet3DSettings): void {
    this.settings = settings || {};
    this.engine.setRenderScale(Number(this.settings.scale || 1));
    this.engine.setKeyboardConfig(
      this.settings.keyboardLayout || '65',
      this.settings.keyboardOrientation || 'viewer',
      this.settings.keyboardLayout === 'macbook',
    );
    this.engine.setCollar(this.settings.collarColor || 'red');
    this.engine.setHeadphones(this.settings.headphone === 'on');
    this.engine.setEyeGazeMode(this.settings.eyeGaze === 'screen' ? 'screen' : 'window');
    this.engine.setFpsCap(Number(this.settings.fpsCap || 0));
    const material = this.settings.nameTagMaterial || 'silver';
    this.engine.setNameTag({
      enabled: this.settings.nameTag !== false,
      name: this.settings.nameTagText || '',
      material: (['silver', 'gold', 'rose', 'cobalt', 'obsidian', 'cream', 'crimson'].includes(material)
        ? material : 'silver') as Parameters<typeof this.engine.setNameTag>[0]['material'],
    });
    this.engine.setTailKeyConfig(
      this.settings.tailMode || 'smart',
      ['W', 'A', 'S', 'D', 'ENTER'],
    );
    // 声音：面板里的总开关 / 静音 / 音量 / 打字音效 / 待机呼噜
    catAudio.setEnabled(this.settings.sound !== false);
    catAudio.setMasterVolume(Number(this.settings.volume ?? 1));
    catAudio.setTypingSoundEnabled(!!this.settings.typingSound);
    catAudio.setIdlePurrEnabled(!!this.settings.idlePurr);
    this.syncAudioMuted();
  }

  /**
   * 窗口被右键「隐藏」或关闭时静音。走 catAudio 的 muted 分支，
   * 打字音/呼噜/猫条/哞叫等所有引擎内音效都会被同一个开关挡住。
   */
  public setAudioVisible(visible: boolean): void {
    const next = Boolean(visible);
    if (this.audioVisible === next) return;
    this.audioVisible = next;
    this.syncAudioMuted();
  }

  private syncAudioMuted(): void {
    catAudio.setMuted(!this.audioVisible || !!this.settings.muted);
  }

  /** 贴边收缩：直接调上游 3D 引擎的屏幕边缘偷看模式（侧趴、只露眼睛和两只爪子）。 */
  public setPeekEdge(edge: PeekEdge): void {
    // 贴边时桌子只露一条缝，杯子/毛线/老鼠这些场景道具必须收起来。
    this.scenes.setSuppressed(edge !== 'none');
    this.engine.setPeekEdge(edge);
  }

  public getPeekEdge(): PeekEdge {
    return this.engine.getPeekEdge();
  }

  public setCat(cat: SkinPatch | null, animate = false): void {
    this.cat = cat;
    const skin = resolveSkin(cat);
    if (animate && this.settings.switchAnimation !== false) this.engine.transitionToSkin(skin);
    else this.engine.setCatSkin(skin);
  }

  /**
   * `sound` 由多猫仲裁决定：同一次按键只让前 N 只猫发声（见 native sound.rs）。
   * 动画照常跑，只是不出声。
   */
  public keyDown(vk: number, repeat = false, sound = true): void {
    this.engine.onKeyDown(vk, repeat);
    // 长按重复不重复发声，否则按住一个键会连成一条噪声
    if (!repeat && sound) catAudio.playKeyDown(vk);
  }

  public keyUp(vk: number, sound = true): void {
    this.engine.onKeyUp(vk);
    if (sound) catAudio.playKeyUp(vk);
  }

  public mouseMove(nx: number, ny: number): void {
    this.engine.onGlobalMouseMove(nx, ny);
  }

  /**
   * 窗口内真实指针移动：引擎的 onPointerMove 才是「贴边探头 / 摸头 / 眼神」的
   * 采样入口（会重置 peekHoveredNow 并对 petMeshes 做射线检测）。此前只转发了
   * onGlobalMouseMove（眼神）+ onWindowCursor，导致贴边时鼠标移过猫头没有探头、
   * 也没有摸头交互。allowPetting 由引擎内部再按隐私模式等状态判断。
   */
  public pointerMove(clientX: number, clientY: number, insideCanvas: boolean, allowPetting: boolean): void {
    this.engine.onPointerMove(clientX, clientY, insideCanvas, allowPetting);
  }

  /** 上游 3D 引擎眼神跟随：relX/relY 相对窗口归一化，允许超界（鼠标在窗外）。 */
  public windowCursor(relX: number, relY: number, overCat: boolean): void {
    this.engine.onWindowCursor(relX, relY, overCat);
  }

  /** 是否落在猫身上（用于 overCat 判定）。 */
  public hitTest(clientX: number, clientY: number): boolean {
    return this.engine.hitTestCatZoneAtClientPoint(clientX, clientY) !== null;
  }

  public mouseDown(button = 'left'): void {
    this.engine.onMouseDown(button);
    catAudio.playMouseDown(button);
  }

  public mouseUp(button = 'left'): void {
    this.engine.onMouseUp(button);
    catAudio.playMouseUp(button);
  }

  public tap(zone: 'head' | 'chin' | 'body' | 'tail'): void {
    if (zone === 'head' || zone === 'chin') this.engine.applyRemotePet(zone);
    else this.engine.applyRemoteTap(zone === 'tail' ? 'tail' : 'body');
  }

  /**
   * 投喂：5 种原版 Churu 猫条交给上游状态机；小鱼干/猫粮是插件新增的两类固体零食，
   * 复用同一套追踪→咀嚼→满足动作，只替换可见道具。
   */
  public startTreat(flavor: string): void {
    if (flavor === 'driedfish' || flavor === 'kibble') {
      this.engine.startSnackMode(flavor);
    } else {
      this.engine.startTreatMode(flavor as TreatFlavor);
    }
  }

  /** 当前投喂类型，供前端提示区分「挤猫条」和「叼小鱼干/啃猫粮」。 */
  public treatKind(): SnackKind {
    return this.engine.getTreatStatus().snackKind || 'none';
  }

  public stopTreat(): void {
    this.engine.stopTreatMode();
  }

  public treatPointer(clientX: number, clientY: number, squeezing: boolean): void {
    this.engine.setTreatPointer(clientX, clientY, squeezing);
  }

  public treatActive(): boolean {
    return this.engine.getTreatStatus().active;
  }

  public mood(name: string): void {
    const demos: Record<string, () => void> = {
      happy: () => this.engine.triggerHappyDemo(),
      pat: () => this.engine.applyRemotePet('chin'),
      angry: () => this.engine.triggerCrossDemo(),
      boop: () => this.engine.triggerBoopDemo(),
      chin: () => this.engine.applyRemotePet('chin'),
      dizzy: () => this.engine.triggerDizzyDemo(),
      sleep: () => this.engine.triggerSleepDemo(),
      wake: () => this.engine.triggerWakeDemo(),
      curious: () => this.triggerCuriousDemo(),
    };
    (demos[name] || demos.happy)();
  }

  /**
   * 编程伴侣气泡的「好奇」动作。agent-bubble-engine / petInteraction 会直接调
   * target.triggerCuriousDemo，旧版 Pet3DDriver 只有 2D driver 补了转发，3D 侧
   * 缺失导致每次气泡触发都报 "target?.triggerCuriousDemo is not a function"。
   * 3D 引擎参数是秒（durSec），气泡引擎对 3D 也传秒，这里直接透传。
   */
  public triggerCuriousDemo(durSec = 3.6): void {
    this.engine.triggerCuriousDemo(durSec);
  }

  /** 场景切换：'keyboard' 为上游默认，'cupPush' 为插件原创的空闲偷推杯子。 */
  public switchScene(name: unknown): SceneId {
    const next = this.scenes.switchScene(name);
    // setSceneExtension 内部会唤醒渲染，切场景时复用它避免停留在低频待机帧。
    this.engine.setSceneExtension(this.scenes);
    return next;
  }

  public toggleScene(name: unknown): SceneId {
    const next = this.scenes.toggleScene(name);
    this.engine.setSceneExtension(this.scenes);
    return next;
  }

  /** 互动场景：其它猫的窗口被收起后，由本窗口替它们渲染。 */
  public setGhostCats(list: Array<{ id: string; color?: string }>): void {
    this.scenes.setGhosts(list);
  }

  public currentScene(): SceneId {
    return this.scenes.currentScene();
  }

  public listScenes(): Array<{ id: SceneId; label: string; active: boolean }> {
    return this.scenes.listScenes();
  }

  /** 空闲随机轮换开关。 */
  public setAutoScene(on: boolean): void {
    this.scenes.setAutoMode(on);
    this.engine.setSceneExtension(this.scenes);
  }

  public autoScene(): boolean {
    return this.scenes.isAutoMode();
  }

  public privacy(active: boolean): void {
    this.engine.setPrivacyMode(active);
  }

  public getState(): string {
    return this.engine.getStateSummary().mood;
  }

  public dispose(): void {
    this.engine.dispose();
  }
}

/** 暴露给宠物窗口的极简全局桥。 */
export function installPet3D(canvas: HTMLCanvasElement): Pet3DDriver {
  const driver = new Pet3DDriver(canvas);
  (window as unknown as Record<string, unknown>).__kurocat3d = driver;
  return driver;
}
