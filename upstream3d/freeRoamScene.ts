/**
 * OTools 插件新增场景：自由跑动。
 *
 * 上游猫固定坐在 homePos，没有散步动画；这里不碰渲染代码，只在每帧平滑改写
 * SceneExtensionContext.home（引擎随后用它计算 catRoot.position），让猫在窗口内
 * 自己选点、走过去、停一会儿再换地方。窗口本身在屏幕上的缓慢换位置由前端负责，
 * 两者叠加就是「小猫自己跑来跑去」。
 *
 * 走路的腿部摆动交给上游原版姿态：home.y 的轻微起伏会被引擎的 squash/bend 吸收，
 * 看起来像小跑颠簸，不新增或重画任何猫咪资源。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';

/**
 * 左右活动范围（世界单位）。上游猫尾默认就伸到窗口右缘，往右多跑会被裁掉，
 * 所以主要往左走、右侧只留一点点余量；猫窗本身在屏幕上的移动由前端负责。
 */
const RANGE_LEFT = 0.95;
const RANGE_RIGHT = 0.18;
/** 相对原位的前后活动范围：往桌沿方向多一点，往屏幕里退少一点。 */
const RANGE_BACK = 0.2;
const RANGE_FRONT = 0.55;
/** 走速（世界单位/秒）。 */
const WALK_SPEED = 0.55;
/** 小跑时身体轻微起伏。 */
const BOB = 0.035;

type Phase = 'pause' | 'walk';

export class FreeRoamScene implements SceneExtension {
  private readonly origin = new THREE.Vector3(0, 0, 0);
  private readonly target = new THREE.Vector3(0, 0, 0);
  private homeRef: THREE.Vector3 | null = null;
  private enabled = false;
  private phase: Phase = 'pause';
  private timer = 1.2;

  public setEnabled(on: boolean): void {
    const was = this.enabled;
    this.enabled = Boolean(on);
    if (!this.enabled) {
      // 切走场景时把小跑起伏收掉，猫留在它跑到的地方继续坐着。
      if (this.homeRef) this.homeRef.y = 0;
      return;
    }
    if (!was) {
      this.phase = 'pause';
      this.timer = 0.6;
    }
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public active(): boolean {
    return this.enabled && this.phase === 'walk';
  }

  public hideDesk(): boolean {
    return false;
  }

  private pickTarget(): void {
    this.target.set(
      this.origin.x - RANGE_LEFT + Math.random() * (RANGE_LEFT + RANGE_RIGHT),
      0,
      this.origin.z - RANGE_BACK + Math.random() * (RANGE_BACK + RANGE_FRONT),
    );
  }

  public step(ctx: SceneExtensionContext): void {
    if (!this.homeRef) {
      this.homeRef = ctx.home;
      this.origin.copy(ctx.home);
      this.target.copy(ctx.home);
      return;
    }
    if (!this.enabled) return;

    const home = this.homeRef;
    this.timer -= ctx.dt;
    if (this.phase === 'pause') {
      home.y *= 0.85;
      if (this.timer > 0) return;
      this.pickTarget();
      this.phase = 'walk';
      return;
    }

    const dx = this.target.x - home.x;
    const dz = this.target.z - home.z;
    const dist = Math.hypot(dx, dz);
    const stepLen = WALK_SPEED * ctx.dt;
    if (dist <= stepLen || dist < 0.02) {
      home.x = this.target.x;
      home.z = this.target.z;
      home.y = 0;
      this.phase = 'pause';
      this.timer = 0.9 + Math.random() * 2.2;
      return;
    }
    home.x += (dx / dist) * stepLen;
    home.z += (dz / dist) * stepLen;
    home.y = BOB * Math.sin(ctx.elapsed * 12);
  }
}
