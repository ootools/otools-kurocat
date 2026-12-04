/**
 * OTools 插件新增场景：小猫钻进猫窝睡觉。
 *
 * 上游引擎本身有打盹/睡觉 idle 动作，但没有猫窝；这里只补程序化猫窝（编织外壳 +
 * 软垫 + 毯子 + 飘起的 Zzz），并让猫在窝里缓慢呼吸、偶尔翻个身。真实键鼠输入
 * 会惊醒它（抬一下头），随后重新蜷回去。不改上游渲染代码。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';

/** 空闲多久才钻窝（秒）。 */
const IDLE_TRIGGER_SEC = 6;
/** 一次「睡姿调整」的间隔（秒）。 */
const TURN_MIN_SEC = 11;
const TURN_VAR_SEC = 8;
/** 惊醒后多久重新睡着（秒）。 */
const WAKE_SEC = 1.6;

type Phase = 'wait' | 'nestle' | 'sleep' | 'startle';

/** Zzz 字形：三段折线，用 Line 画出来，不依赖字体资源。 */
function makeZ(): THREE.Line {
  const geo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(-0.05, 0.07, 0),
    new THREE.Vector3(0.05, 0.07, 0),
    new THREE.Vector3(-0.05, -0.07, 0),
    new THREE.Vector3(0.05, -0.07, 0),
  ]);
  const mat = new THREE.LineBasicMaterial({ color: '#e8f3ff', transparent: true, opacity: 0.9 });
  return new THREE.Line(geo, mat);
}

export class SleepScene implements SceneExtension {
  private readonly group = new THREE.Group();
  private readonly nest = new THREE.Group();
  private readonly pillow = new THREE.Mesh();
  private readonly blanket = new THREE.Group();
  private readonly zzz: THREE.Line[] = [];
  private readonly zzzAge = [0, 0.45, 0.9];
  private readonly home = new THREE.Vector3();
  private readonly origin = new THREE.Vector3();
  private readonly gazeOut = new THREE.Vector3();
  private attached = false;
  private pendingEnable = false;
  private enabled = false;

  private phase: Phase = 'wait';
  private phaseTime = 0;
  private nextAt = IDLE_TRIGGER_SEC;
  private lastInputTick = -1;
  private nextTurn = TURN_MIN_SEC;
  private turnOffset = 0;
  private turnFrom = 0;
  private turnTo = 0;
  private sleepTime = 0;

  constructor() {
    // 编织外壳：压扁的圆环，前半段更高，像一只敞口的猫窝。
    const shellMat = new THREE.MeshBasicMaterial({ color: '#b58a5e' });
    const rimMat = new THREE.MeshBasicMaterial({ color: '#8e6842' });
    const shell = new THREE.Mesh(new THREE.TorusGeometry(0.72, 0.19, 12, 32), shellMat);
    shell.rotation.x = -Math.PI / 2;
    shell.position.y = 0.17;
    shell.scale.set(1, 0.75, 0.82);
    this.nest.add(shell);

    // 前沿半环：挡住猫的下半身，看起来像是蜷在窝里露出头和耳朵。
    const front = new THREE.Mesh(
      new THREE.CylinderGeometry(0.70, 0.70, 0.24, 24, 1, true, 0, Math.PI),
      shellMat,
    );
    front.position.set(0, 0.12, 0.05);
    front.scale.z = 0.82;
    this.nest.add(front);
    const lip = new THREE.Mesh(new THREE.TorusGeometry(0.69, 0.028, 8, 28), rimMat);
    lip.rotation.x = -Math.PI / 2;
    lip.position.y = 0.25;
    lip.scale.z = 0.82;
    this.nest.add(lip);

    const pillowMat = new THREE.MeshBasicMaterial({ color: '#e8d7bd' });
    const pillow = new THREE.Mesh(new THREE.SphereGeometry(0.58, 20, 12), pillowMat);
    pillow.scale.set(1, 0.17, 0.76);
    pillow.position.y = 0.10;
    this.pillow = pillow;
    this.nest.add(pillow);

    // 小毯子：几条叠在窝边的浅色布片。
    const blanketMat = new THREE.MeshBasicMaterial({ color: '#8fb0c8', side: THREE.DoubleSide });
    for (let i = 0; i < 3; i++) {
      const fold = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.018, 0.22), blanketMat);
      fold.position.set(-0.36 + i * 0.06, 0.14 + i * 0.012, 0.28);
      fold.rotation.y = 0.2 + i * 0.15;
      this.blanket.add(fold);
    }
    this.nest.add(this.blanket);

    for (let i = 0; i < 3; i++) {
      const z = makeZ();
      z.visible = false;
      z.scale.setScalar(0.7 + i * 0.22);
      this.zzz.push(z);
      this.group.add(z);
    }

    this.group.add(this.nest);
    this.group.visible = false;
    this.group.renderOrder = 26;
  }

  public setEnabled(on: boolean): void {
    const was = this.enabled;
    this.enabled = Boolean(on);
    if (!this.enabled) {
      this.group.visible = false;
      this.phase = 'wait';
      this.phaseTime = 0;
      for (const z of this.zzz) z.visible = false;
      this.home.y = 0;
      return;
    }
    if (!was) {
      this.group.visible = true;
      if (this.attached) this.resetRound();
      else this.pendingEnable = true;
    }
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public active(): boolean {
    // 交给上游的低频待机/打盹动画，不强制高帧率。
    return false;
  }

  public hideDesk(): boolean {
    return true;
  }

  private resetRound(): void {
    this.phase = 'wait';
    this.phaseTime = 0;
    this.nextAt = IDLE_TRIGGER_SEC;
    this.sleepTime = 0;
    this.nextTurn = TURN_MIN_SEC;
    this.turnOffset = 0;
    this.turnFrom = 0;
    this.turnTo = 0;
    this.home.copy(this.origin);
    for (const z of this.zzz) z.visible = false;
  }

  private updateZzz(ctx: SceneExtensionContext): void {
    const visible = this.phase === 'sleep';
    for (let i = 0; i < this.zzz.length; i++) {
      const z = this.zzz[i];
      z.visible = visible;
      if (!visible) continue;
      this.zzzAge[i] += ctx.dt;
      if (this.zzzAge[i] > 3.2) this.zzzAge[i] -= 3.2;
      const u = this.zzzAge[i] / 3.2;
      z.position.set(
        this.home.x + 0.30 + u * 0.16 + Math.sin(u * 5 + i) * 0.03,
        0.80 + u * 0.62,
        this.home.z + 0.10,
      );
      (z.material as THREE.LineBasicMaterial).opacity = 0.75 * Math.sin(Math.PI * u);
    }
  }

  public step(ctx: SceneExtensionContext): void {
    if (!this.attached) {
      this.attached = true;
      this.home.copy(ctx.home);
      this.origin.copy(ctx.home);
      this.nest.position.set(this.origin.x, 0, this.origin.z + 0.06);
      ctx.scene.add(this.group);
      if (this.pendingEnable) {
        this.pendingEnable = false;
        this.setEnabled(true);
      }
      return;
    }
    if (!this.enabled) return;

    const inputHappened = this.lastInputTick >= 0 && ctx.inputTick !== this.lastInputTick;
    this.lastInputTick = ctx.inputTick;
    if (inputHappened && this.phase === 'sleep') {
      this.phase = 'startle';
      this.phaseTime = 0;
      this.nextAt = ctx.idleSec + IDLE_TRIGGER_SEC;
      this.nextTurn = ctx.idleSec + TURN_MIN_SEC;
    }

    this.phaseTime += ctx.dt;
    switch (this.phase) {
      case 'wait':
        if (ctx.idleSec >= this.nextAt) {
          this.phase = 'nestle';
          this.phaseTime = 0;
        }
        break;
      case 'nestle': {
        const u = Math.min(1, this.phaseTime / 1.4);
        // 慢慢往窝中心缩，同时略微下沉，像钻进去蜷起来。
        this.home.x = THREE.MathUtils.lerp(this.origin.x, this.origin.x - 0.06, u);
        this.home.y = -0.035 * u;
        if (u >= 1) {
          this.phase = 'sleep';
          this.phaseTime = 0;
          this.sleepTime = 0;
          this.nextTurn = TURN_MIN_SEC + Math.random() * TURN_VAR_SEC;
        }
        break;
      }
      case 'sleep': {
        this.sleepTime += ctx.dt;
        // 呼吸起伏：慢而浅，偶尔翻个身（横向小幅挪动）。
        const breath = Math.sin(ctx.elapsed * 1.7) * 0.014;
        if (this.sleepTime >= this.nextTurn) {
          this.turnFrom = this.turnOffset;
          this.turnTo = (Math.random() * 2 - 1) * 0.09;
          this.nextTurn = this.sleepTime + TURN_MIN_SEC + Math.random() * TURN_VAR_SEC;
          this.phaseTime = 0;
        }
        const turning = Math.min(1, this.phaseTime / 1.6);
        this.turnOffset = THREE.MathUtils.lerp(this.turnFrom, this.turnTo, turning * turning * (3 - 2 * turning));
        this.home.x = this.origin.x - 0.06 + this.turnOffset;
        this.home.y = -0.035 + breath;
        this.pillow.scale.y = 0.17 + breath * 0.35;
        break;
      }
      case 'startle': {
        const u = Math.min(1, this.phaseTime / WAKE_SEC);
        this.home.y = -0.035 + 0.13 * Math.sin(Math.PI * u);
        if (u >= 1) {
          this.phase = 'sleep';
          this.phaseTime = 0;
          this.nextTurn = this.sleepTime + TURN_MIN_SEC;
        }
        break;
      }
    }
    this.updateZzz(ctx);
  }

  /** 睡着时不给爪子目标，让上游用原版收爪/蜷缩姿态。 */
  public pawTarget(): THREE.Vector3 | null {
    return null;
  }

  /** 睡着了不看鼠标，视线交给上游的默认闭眼行为。 */
  public gazeTarget(): THREE.Vector3 | null {
    if (!this.enabled || this.phase !== 'sleep') return null;
    this.gazeOut.set(this.home.x, 0.24, this.home.z + 0.35);
    return this.gazeOut;
  }
}
