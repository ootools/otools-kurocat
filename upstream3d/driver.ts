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

/** 把 OTools store 的猫对象映射为上游 CatSkinConfig。内置猫直接用上游原版定义。 */
export function resolveSkin(cat: SkinPatch | null): CatSkinConfig {
  const skinId = ID_MAP[cat?.id || ''] || 'black';
  const base = BUILTIN_WEB_CATS.find((item) => item.id === skinId) || BUILTIN_WEB_CATS[0];
  if (skinId !== 'black' && !cat?.palette) return { ...base };
  const p = cat?.palette || {};
  return {
    ...base,
    id: cat?.id || base.id,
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
}

export class Pet3DDriver {
  private readonly engine: KuroCatEngine3D;
  private settings: Pet3DSettings = {};
  private cat: SkinPatch | null = null;

  constructor(canvas: HTMLCanvasElement, host?: HandoverStageHost) {
    this.engine = new KuroCatEngine3D(canvas, { embedded: true, stageHost: host });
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
  }

  public setCat(cat: SkinPatch | null, animate = false): void {
    this.cat = cat;
    const skin = resolveSkin(cat);
    if (animate && this.settings.switchAnimation !== false) this.engine.transitionToSkin(skin);
    else this.engine.setCatSkin(skin);
  }

  public keyDown(vk: number, repeat = false): void {
    this.engine.onKeyDown(vk, repeat);
  }

  public keyUp(vk: number): void {
    this.engine.onKeyUp(vk);
  }

  public mouseMove(nx: number, ny: number): void {
    this.engine.onGlobalMouseMove(nx, ny);
  }

  public mouseDown(button = 'left'): void {
    this.engine.onMouseDown(button);
  }

  public mouseUp(button = 'left'): void {
    this.engine.onMouseUp(button);
  }

  public tap(zone: 'head' | 'chin' | 'body' | 'tail'): void {
    if (zone === 'head' || zone === 'chin') this.engine.applyRemotePet(zone);
    else this.engine.applyRemoteTap(zone === 'tail' ? 'tail' : 'body');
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
