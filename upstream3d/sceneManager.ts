/**
 * OTools 桌宠场景管理器。
 *
 * 上游 3D 引擎的默认状态就是「键盘场景」（猫看键盘 / 跟着键鼠动作）。
 * 这里把它和插件原创场景统一成可切换的场景列表，接入引擎的 SceneExtension。
 * 新增场景只需在 SCENES 里注册一个 SceneExtension + 切入/切出回调，
 * 引擎侧、Panel 侧、右键菜单侧都不用再改分支。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';
import { CupPushScene } from './cupPushScene';

export type SceneId = 'keyboard' | 'cupPush';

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
  return null;
}

export class SceneManager implements SceneExtension {
  private readonly scenes = new Map<SceneId, RegisteredScene>();
  private current: SceneId = 'keyboard';

  constructor() {
    const cupPush = new CupPushScene();
    this.register({ id: 'keyboard', label: '键盘场景', extension: null });
    this.register({
      id: 'cupPush',
      label: '偷推杯子',
      extension: cupPush,
      setEnabled: (on) => cupPush.setEnabled(on),
      isEnabled: () => cupPush.isEnabled(),
    });
  }

  private register(scene: RegisteredScene): void {
    if (this.scenes.has(scene.id)) return;
    this.scenes.set(scene.id, scene);
    // 引擎只挂一个扩展：管理器自己就是那个扩展，由它转发给当前场景。
    if (this.current === scene.id) scene.setEnabled?.(true);
    else scene.setEnabled?.(false);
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

  /** 切换场景；未知场景名原样忽略，返回切换后的实际场景。 */
  public switchScene(value: unknown): SceneId {
    const id = normalize(value);
    if (!id || !this.scenes.has(id) || id === this.current) return this.current;
    this.scenes.get(this.current)?.setEnabled?.(false);
    this.current = id;
    this.scenes.get(id)?.setEnabled?.(true);
    return this.current;
  }

  /** 点同一个场景再点一次时回到键盘场景，方便 Panel / 右键菜单当开关用。 */
  public toggleScene(value: unknown): SceneId {
    const id = normalize(value);
    if (!id) return this.current;
    return this.switchScene(this.current === id ? 'keyboard' : id);
  }

  public step(ctx: SceneExtensionContext): void {
    this.scenes.get(this.current)?.extension?.step(ctx);
  }

  public pawTarget(side: 'L' | 'R'): THREE.Vector3 | null {
    return this.scenes.get(this.current)?.extension?.pawTarget?.(side) ?? null;
  }

  public gazeTarget(): THREE.Vector3 | null {
    return this.scenes.get(this.current)?.extension?.gazeTarget?.() ?? null;
  }

  public active(): boolean {
    return Boolean(this.scenes.get(this.current)?.extension?.active?.());
  }

  /** 当前场景是否要隐藏上游键鼠（推杯子场景会换成自己的桌面）。 */
  public hideDesk(): boolean {
    return Boolean(this.scenes.get(this.current)?.extension?.hideDesk?.());
  }

  public dispose(): void {
    for (const scene of this.scenes.values()) scene.extension?.dispose?.();
    this.scenes.clear();
  }
}
