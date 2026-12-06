/**
 * OTools 大肥鱼桌宠驱动：直接使用上游 KuroCat 的完整 2D 引擎 catEngine.ts，
 * catBreed='dafeiyu' 时它内部会启用 DaFeiYuRenderer（原版 webp 精灵 +
 * 程序化鲸鱼尾巴 / chibi 手 / Live2D 眼神 / 鼠标 / 键盘 / 按键气泡）。
 *
 * 这一份是上游源码逐字打包，只把音效 stub 掉，渲染逻辑一行不改。
 */
import { KuroCatEngine, type PeekEdge } from './upstream/src/catEngine';
import type { SnackKind } from './upstream/src/treatTypes';
import type { KeyboardLayoutId } from './upstream/src/keyboardLayout';
import type { KeyboardOrientation, TailKeyMode } from './upstream/src/tailKeyTypes';
import { catAudio } from './stubs/audio';

export interface DafeiyuSettings {
  scale?: number;
  opacity?: number;
  keyboardLayout?: string;
  keyboardOrientation?: string;
  collarColor?: string;
  headphone?: string;
  nameTag?: boolean;
  nameTagText?: string;
  nameTagMaterial?: string;
  privacyGuard?: boolean;
  fpsCap?: number;
  showKeyBubbles?: boolean;
  showStatusBubble?: boolean;
  tailMode?: string;
  eyeGaze?: string;
  sound?: boolean;
  muted?: boolean;
  volume?: number;
  typingSound?: boolean;
  idlePurr?: boolean;
}

export class DafeiyuDriver {
  private readonly engine: KuroCatEngine;
  private settings: DafeiyuSettings = {};
  /** 窗口隐藏/关闭后不再发声。 */
  private audioVisible = true;

  constructor(canvas: HTMLCanvasElement) {
    this.engine = new KuroCatEngine(canvas, { embedded: true });
    this.engine.catBreed = 'dafeiyu';
    this.engine.start();
  }

  public resize(): void {
    this.engine.resize();
  }

  /**
   * 贴边临时缩放：2D 大肥鱼贴边时头会被屏幕右缘裁掉一部分（眼睛看不清），
   * 缩小渲染比例能让整只猫（含头）更完整地落在可视区内。传 null 恢复用户设置。
   */
  public setPeekScale(scale: number | null): void {
    const base = Number(this.settings.scale || 1);
    const next = scale === null ? base : Math.max(0.2, Math.min(1.5, scale));
    this.engine.setRenderScale(next);
  }

  public applySettings(settings: DafeiyuSettings): void {
    this.settings = settings || {};
    this.engine.setRenderScale(Number(this.settings.scale || 1));
    this.engine.setKeyboardConfig(
      (this.settings.keyboardLayout || '65') as KeyboardLayoutId,
      (this.settings.keyboardOrientation === 'viewer' ? 'viewer' : 'cat') as KeyboardOrientation,
      this.settings.keyboardLayout === 'macbook',
    );
    this.engine.setHeadphones(this.settings.headphone === 'on');
    this.engine.setEyeGazeMode(this.settings.eyeGaze === 'window' ? 'window' : 'screen');
    this.engine.setFpsCap(Number(this.settings.fpsCap || 0));
    this.engine.showKeyBubbles = this.settings.showKeyBubbles !== false;
    this.engine.setTailKeyConfig(
      (this.settings.tailMode || 'smart') as TailKeyMode,
      [],
    );
    const material = this.settings.nameTagMaterial || 'silver';
    this.engine.setNameTag({
      enabled: this.settings.nameTag !== false,
      name: this.settings.nameTagText || '',
      material: (['silver', 'gold', 'rose', 'cobalt', 'obsidian', 'cream', 'crimson'].includes(material)
        ? material : 'silver') as Parameters<typeof this.engine.setNameTag>[0]['material'],
    });
    // 声音：总开关 / 静音 / 音量 / 打字音效 / 待机呼噜
    catAudio.setEnabled(this.settings.sound !== false);
    catAudio.setMasterVolume(Number(this.settings.volume ?? 1));
    catAudio.setTypingSoundEnabled(!!this.settings.typingSound);
    catAudio.setIdlePurrEnabled(!!this.settings.idlePurr);
    this.syncAudioMuted();
  }

  /** 窗口隐藏/关闭时静音，覆盖打字音、呼噜、猫条等所有上游音效。 */
  public setAudioVisible(visible: boolean): void {
    const next = Boolean(visible);
    if (this.audioVisible === next) return;
    this.audioVisible = next;
    this.syncAudioMuted();
  }

  private syncAudioMuted(): void {
    catAudio.setMuted(!this.audioVisible || !!this.settings.muted);
  }

  public setPrivacy(active: boolean): void {
    this.engine.setPrivacyMode(active);
  }

  public onKey(vk: number, repeat = false): void {
    this.engine.onKeyDown(vk, repeat);
    // 长按重复不重复发声
    if (!repeat) catAudio.playKeyDown(vk);
  }

  public onKeyUp(vk: number): void {
    this.engine.onKeyUp(vk);
    catAudio.playKeyUp(vk);
  }

  public onMouseMove(nx: number, ny: number): void {
    this.engine.onGlobalMouseMove(nx, ny);
  }

  /** 上游 Live2D 眼神：relX/relY 是相对窗口的归一化坐标，允许超界（鼠标在窗外）。 */
  public windowCursor(relX: number, relY: number, overCat: boolean): void {
    this.engine.onWindowCursor(relX, relY, overCat);
  }

  /** 是否落在猫身上（用于 overCat 判定，避免空窗口时也触发摸头）。 */
  public hitTest(clientX: number, clientY: number): boolean {
    return this.engine.hitTestCatZoneAtClientPoint(clientX, clientY) !== null;
  }

  public onMouseClick(left: boolean): void {
    if (left) {
      this.engine.onMouseDown('left');
      catAudio.playMouseDown('left');
    } else {
      this.engine.onMouseUp('left');
      catAudio.playMouseUp('left');
    }
  }

  public tap(zone: 'head' | 'chin' | 'body' | 'tail'): void {
    if (zone === 'head' || zone === 'chin') this.engine.applyRemotePet(zone);
    else this.engine.applyRemoteTap(zone === 'tail' ? 'tail' : 'body');
  }

  /**
   * 编程伴侣气泡在「好奇/思考」状态下会调用它。2D 引擎签名是毫秒，
   * 气泡对 2D 传的正是毫秒值（is3d ? 秒 : 毫秒），这里直接转发。
   */
  public triggerCuriousDemo(durationMs = 2600): void {
    this.engine.triggerCuriousDemo(durationMs);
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
    };
    (demos[name] || demos.happy)();
  }

  public startTreat(flavor: string): void {
    if (flavor === 'driedfish' || flavor === 'kibble') {
      this.engine.startSnackMode(flavor);
    } else {
      this.engine.startTreatMode(flavor as Parameters<typeof this.engine.startTreatMode>[0]);
    }
  }

  public treatKind(): SnackKind {
    return this.engine.getTreatStatus().snackKind || 'none';
  }

  /** 贴边收缩：上游 2D 引擎同样支持 right 边缘偷看。 */
  public setPeekEdge(edge: PeekEdge): void {
    this.engine.setPeekEdge(edge);
  }

  public getPeekEdge(): PeekEdge {
    return this.engine.getPeekEdge();
  }

  /**
   * peek 时猫头中心距画布右缘的 CSS 像素，供宿主贴边落位补偿。
   * 2D 内缩 = edgeInset(逻辑单位) × uniformScale / dpr，而 uniformScale 随
   * 设置里的 scale 变化，所以必须实时问引擎，不能用固定值。
   */
  public peekInsetCss(): number {
    const e = this.engine as unknown as {
      canvas?: HTMLCanvasElement;
      catBreed: string;
      catTopY: number;
      catHeight: number;
      catCenterX: number;
      getDafeiyuPivotX?: () => number;
      logicalToCssPoint?: (lx: number, ly: number) => { x: number; y: number } | null;
    };
    const canvas = e.canvas;
    if (!canvas || !e.logicalToCssPoint) return 0;
    const isDafeiyu = e.catBreed === "dafeiyu";
    const pivotX = isDafeiyu ? (e.getDafeiyuPivotX?.() ?? 196) : e.catCenterX;
    const pivotY = isDafeiyu ? 176 : e.catTopY + 0.24 * e.catHeight;
    const head = e.logicalToCssPoint(pivotX, pivotY);
    if (!head) return 0;
    const widthCss = canvas.getBoundingClientRect?.().width || canvas.clientWidth || window.innerWidth;
    return Math.max(0, widthCss - head.x);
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

  public dispose(): void {
    this.engine.stop();
  }
}

export function installDafeiyu(canvas: HTMLCanvasElement): DafeiyuDriver {
  const driver = new DafeiyuDriver(canvas);
  (window as unknown as Record<string, unknown>).__kurocatDafeiyu = driver;
  return driver;
}
