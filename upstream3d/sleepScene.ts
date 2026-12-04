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
  /** 两个枕头：粉色在左、蓝色在右，每轮随机挑一个趴。 */
  private readonly pillows: THREE.Mesh[] = [];
  /** 本轮趴在哪个枕头上（0=粉 1=蓝）。 */
  private pillowIndex = 0;
  /** 猫窝中心相对 origin 的横向偏移：跟着选中的枕头走。 */
  private sleepX = -0.10;
  private readonly blanket = new THREE.Group();
  private readonly zzz: THREE.Line[] = [];
  private readonly zzzAge = [0, 0.45, 0.9];
  private readonly home = new THREE.Vector3();
  private readonly origin = new THREE.Vector3();
  private readonly pawOut = new THREE.Vector3();
  private readonly gazeOut = new THREE.Vector3();
  /** 引擎的 homePos 引用：必须改它才能真正驱动猫下沉/钻窝。 */
  private homeRef: THREE.Vector3 | null = null;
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
  /** 是否借用了上游原版睡眠姿态；切走场景时要还回去。 */
  private sleepForced = false;

  constructor() {
    // 编织外壳：猫本体缩放 0.90、头高 ~1.4 世界单位，窝必须比它大一圈才装得下。
    const shellMat = new THREE.MeshBasicMaterial({ color: '#b58a5e', side: THREE.DoubleSide });
    const rimMat = new THREE.MeshBasicMaterial({ color: '#8e6842' });
    const shell = new THREE.Mesh(new THREE.TorusGeometry(1.18, 0.26, 12, 36), shellMat);
    shell.rotation.x = -Math.PI / 2;
    shell.position.y = 0.28;
    shell.scale.set(1, 0.82, 1);
    this.nest.add(shell);

    // 前沿半环：挡住猫的下半身，看起来像是蜷在窝里只露出头和耳朵。
    // CylinderGeometry 的 theta=0 在 +x 方向；要拿到朝向镜头（+z）的半圈，
    // 必须 thetaStart=-PI/2、thetaLength=PI，否则挡的是右侧，猫照样整只站在窝前。
    const front = new THREE.Mesh(
      new THREE.CylinderGeometry(1.16, 1.16, 0.62, 32, 1, true, -Math.PI / 2, Math.PI),
      shellMat,
    );
    front.position.y = 0.31;
    front.scale.z = 0.82;
    this.nest.add(front);
    const lip = new THREE.Mesh(new THREE.TorusGeometry(1.16, 0.045, 8, 36, Math.PI), rimMat);
    lip.rotation.x = -Math.PI / 2;
    lip.rotation.z = -Math.PI / 2;
    lip.position.y = 0.62;
    lip.scale.z = 0.82;
    this.nest.add(lip);

    // 两个枕头并排：粉在左、蓝在右。猫本体比枕头大，趴上去时枕头只托住头和前半身。
    const pillowSpecs = [
      { color: '#f0a8c4', x: -0.52 },
      { color: '#8fb8e8', x: 0.52 },
    ];
    for (const spec of pillowSpecs) {
      const pillow = new THREE.Mesh(
        new THREE.SphereGeometry(0.82, 22, 14),
        new THREE.MeshBasicMaterial({ color: spec.color }),
      );
      pillow.scale.set(1, 0.16, 0.72);
      // 往后靠、往上抬：窝的前半环会挡住低处，抬高才能从猫头两侧露出来。
      pillow.position.set(spec.x, 0.40, -0.12);
      pillow.rotation.z = spec.x < 0 ? 0.12 : -0.12;
      pillow.rotation.y = spec.x < 0 ? 0.18 : -0.18;
      this.pillows.push(pillow);
      this.nest.add(pillow);
    }

    // 小毯子：几条叠在窝前沿的浅色布片。
    const blanketMat = new THREE.MeshBasicMaterial({ color: '#8fb0c8', side: THREE.DoubleSide });
    for (let i = 0; i < 3; i++) {
      const fold = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.022, 0.30), blanketMat);
      fold.position.set(-0.58 + i * 0.08, 0.44 + i * 0.014, 0.86);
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
      for (const pillow of this.pillows) pillow.scale.y = 0.16;
      // 切走场景时把引擎 homePos 归位，猫才不会陷在地板下。
      this.homeRef?.copy(this.origin);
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

  /**
   * 切走场景时把睡眠姿态还给引擎。
   *
   * `setEnabled(false)` 只有道具可见性，没有 ctx 也就调不到 `setSleep`；而切走之后
   * 引擎不再 step 这个场景，猫会一直闭着眼躺在原地——踢球、激光笔、爬树都中过招。
   */
  public deactivate(ctx: SceneExtensionContext): void {
    if (this.sleepForced) {
      ctx.setSleep?.(false);
      this.sleepForced = false;
    }
    this.homeRef?.copy(this.origin);
    this.home.y = 0;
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
    // 每轮随机换一个枕头，看起来像自己挑地方趴
    this.pillowIndex = Math.random() < 0.5 ? 0 : 1;
    // 往选中的枕头那边偏一点，看起来是趴/枕在它上面
    this.sleepX = this.pillowIndex === 0 ? -0.40 : 0.40;
    this.home.copy(this.origin);
    for (const z of this.zzz) z.visible = false;
    this.sleepForced = false;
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
        this.home.x + 0.42 + u * 0.20 + Math.sin(u * 5 + i) * 0.03,
        1.35 + u * 0.66,
        this.home.z + 0.16,
      );
      (z.material as THREE.LineBasicMaterial).opacity = 0.75 * Math.sin(Math.PI * u);
    }
  }

  public step(ctx: SceneExtensionContext): void {
    if (!this.attached) {
      this.attached = true;
      this.homeRef = ctx.home;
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
    if (!this.enabled) {
      if (this.sleepForced) {
        ctx.setSleep?.(false);
        this.sleepForced = false;
      }
      return;
    }

    const inputHappened = this.lastInputTick >= 0 && ctx.inputTick !== this.lastInputTick;
    this.lastInputTick = ctx.inputTick;
    if (inputHappened && this.phase === 'sleep') {
      ctx.setSleep?.(false);
      this.sleepForced = false;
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
        const u = Math.min(1, this.phaseTime / 1.8);
        // 往窝中心缩并明显下沉：猫本体缩放 0.9，沉 0.38 后头还在窝沿之上，
        // 身体和爪子被前半环挡住，才是「钻进窝里」而不是「站在窝前」。
        this.home.x = THREE.MathUtils.lerp(this.origin.x, this.origin.x + this.sleepX, u);
        // 枕头高 0.16，趴上去比直接躺窝底略高一点
        this.home.y = -0.34 * u;
        this.home.z = THREE.MathUtils.lerp(this.origin.z, this.origin.z - 0.10, u);
        if (u >= 1) {
          // 借用上游原版闭眼/蜷缩姿态，不做自绘表情。
          ctx.setSleep?.(true);
          this.sleepForced = true;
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
        const breath = Math.sin(ctx.elapsed * 1.7) * 0.018;
        if (this.sleepTime >= this.nextTurn) {
          this.turnFrom = this.turnOffset;
          this.turnTo = (Math.random() * 2 - 1) * 0.09;
          this.nextTurn = this.sleepTime + TURN_MIN_SEC + Math.random() * TURN_VAR_SEC;
          this.phaseTime = 0;
        }
        const turning = Math.min(1, this.phaseTime / 1.6);
        this.turnOffset = THREE.MathUtils.lerp(this.turnFrom, this.turnTo, turning * turning * (3 - 2 * turning));
        this.home.x = this.origin.x + this.sleepX + this.turnOffset;
        this.home.y = -0.34 + breath;
        this.home.z = this.origin.z - 0.10;
        // 被压住的那只枕头随呼吸微微起伏
        const pillow = this.pillows[this.pillowIndex];
        if (pillow) pillow.scale.y = 0.16 + breath * 0.35;
        break;
      }
      case 'startle': {
        const u = Math.min(1, this.phaseTime / WAKE_SEC);
        this.home.y = -0.34 + 0.20 * Math.sin(Math.PI * u);
        if (u >= 1) {
          this.phase = 'sleep';
          this.phaseTime = 0;
          this.nextTurn = this.sleepTime + TURN_MIN_SEC;
        }
        break;
      }
    }
    this.updateZzz(ctx);
    // 把算出的位置写回引擎 homePos：只改内部副本不会让猫真的下沉。
    ctx.home.copy(this.home);
  }

  /** 两只前爪收到胸前窝沿内，配合下沉做出蜷缩姿态。 */
  public pawTarget(side: 'L' | 'R'): THREE.Vector3 | null {
    if (!this.enabled || this.phase === 'wait') return null;
    const dir = side === 'L' ? -1 : 1;
    const tuck = this.phase === 'nestle'
      ? Math.min(1, this.phaseTime / 1.8)
      : this.phase === 'startle' ? 0.35 : 1;
    this.pawOut.set(
      this.home.x + dir * THREE.MathUtils.lerp(0.34, 0.18, tuck),
      THREE.MathUtils.lerp(0.34, 0.30, tuck),
      this.home.z + THREE.MathUtils.lerp(0.62, 0.34, tuck),
    );
    return this.pawOut;
  }

  /** 睡着时视线落在窝沿，不看鼠标。 */
  public gazeTarget(): THREE.Vector3 | null {
    if (!this.enabled || this.phase === 'wait') return null;
    this.gazeOut.set(this.home.x, 0.34, this.home.z + 0.45);
    return this.gazeOut;
  }
}
