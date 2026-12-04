/**
 * OTools 插件新增场景：小猫追逐激光笔。
 *
 * 地毯上一个红点忽快忽慢地乱窜、偶尔停顿；猫盯着它追过去，靠近时伸爪扑击，
 * 扑中/扑空后红点都会「嗖」地跳到别处，继续下一轮。真实键鼠输入会让红点消失、
 * 猫装作没事，再次空闲继续。红点、光晕、地毯都是程序化几何，猫的追扑用
 * SceneExtensionContext.home 与 pawTarget 借用上游原版姿态。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';

const IDLE_TRIGGER_SEC = 4.5;
/** 红点移动速度与换点间隔（世界单位/秒、秒）。 */
const DOT_MIN_SPEED = 0.55;
const DOT_MAX_SPEED = 1.35;
const RETARGET_MIN = 1.1;
const RETARGET_VAR = 1.6;
/** 多近才扑（世界单位）。 */
const POUNCE_DIST = 0.30;
const POUNCE_SEC = 0.38;
/** 红点活动范围（相对 home）。 */
const RANGE_X = 1.05;
const RANGE_NEAR = 0.20;
const RANGE_FAR = 1.55;

type Phase = 'wait' | 'chase' | 'pounce' | 'freeze';

function smooth(u: number): number {
  const x = Math.max(0, Math.min(1, u));
  return x * x * (3 - 2 * x);
}

export class LaserScene implements SceneExtension {
  private readonly group = new THREE.Group();
  private readonly dot = new THREE.Group();
  private readonly haloMat: THREE.MeshBasicMaterial;
  private readonly target = new THREE.Vector3();
  private readonly from = new THREE.Vector3();
  private readonly home = new THREE.Vector3();
  private readonly origin = new THREE.Vector3();
  /** 引擎的 homePos 引用：只有写回它，猫才会真的跟着红点跑。 */
  private homeRef: THREE.Vector3 | null = null;
  private readonly pawOut = new THREE.Vector3();
  private readonly gazeOut = new THREE.Vector3();
  private attached = false;
  private pendingEnable = false;
  private enabled = false;

  private phase: Phase = 'wait';
  private phaseTime = 0;
  private nextAt = IDLE_TRIGGER_SEC;
  private lastInputTick = -1;
  private retargetIn = 0;
  private pauseIn = 0;
  private dotSpeed = DOT_MIN_SPEED;
  private pounceSide: 'L' | 'R' = 'R';
  private misses = 0;

  constructor() {
    const carpetMat = new THREE.MeshBasicMaterial({ color: '#d9c6a8', side: THREE.DoubleSide });
    const carpet = new THREE.Mesh(new THREE.CircleGeometry(1.85, 36), carpetMat);
    carpet.rotation.x = -Math.PI / 2;
    carpet.scale.y = 0.72;
    this.group.add(carpet);
    const rugEdgeMat = new THREE.MeshBasicMaterial({ color: '#aa8f6a' });
    const edge = new THREE.Mesh(new THREE.RingGeometry(1.78, 1.85, 36), rugEdgeMat);
    edge.rotation.x = -Math.PI / 2;
    edge.scale.y = 0.72;
    edge.position.y = 0.002;
    this.group.add(edge);

    const dotMat = new THREE.MeshBasicMaterial({ color: '#ff3b30' });
    this.haloMat = new THREE.MeshBasicMaterial({
      color: '#ff5a4a', transparent: true, opacity: 0.42, depthWrite: false,
    });
    const core = new THREE.Mesh(new THREE.SphereGeometry(0.045, 14, 10), dotMat);
    const halo = new THREE.Mesh(new THREE.CircleGeometry(0.14, 20), this.haloMat);
    halo.rotation.x = -Math.PI / 2;
    halo.position.y = -0.012;
    this.dot.add(core, halo);
    this.group.add(this.dot);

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
      this.home.y = 0;
      // 切走场景时归位，猫不会停在追红点跑到的地方。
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

  public active(): boolean {
    return this.enabled && this.phase !== 'wait' && this.phase !== 'freeze';
  }

  public hideDesk(): boolean {
    return true;
  }

  private resetRound(): void {
    this.phase = 'wait';
    this.phaseTime = 0;
    this.nextAt = IDLE_TRIGGER_SEC;
    this.home.copy(this.origin);
    this.misses = 0;
  }

  private pickTarget(): void {
    // 偏向远离当前位置，避免红点原地打转；偶尔停在原地让猫扑空。
    const awayX = this.dot.position.x >= this.origin.x ? -1 : 1;
    this.target.set(
      THREE.MathUtils.clamp(
        this.origin.x + (Math.random() < 0.6 ? awayX : Math.random() * 2 - 1) * RANGE_X,
        this.origin.x - RANGE_X,
        this.origin.x + RANGE_X,
      ),
      0.03,
      this.origin.z + RANGE_NEAR + Math.random() * (RANGE_FAR - RANGE_NEAR),
    );
    this.from.copy(this.dot.position);
    this.dotSpeed = DOT_MIN_SPEED + Math.random() * (DOT_MAX_SPEED - DOT_MIN_SPEED);
    this.retargetIn = RETARGET_MIN + Math.random() * RETARGET_VAR;
    this.pauseIn = Math.random() < 0.25 ? 0.35 + Math.random() * 0.45 : 0;
  }

  public step(ctx: SceneExtensionContext): void {
    if (!this.attached) {
      this.attached = true;
      this.homeRef = ctx.home;
      this.home.copy(ctx.home);
      this.origin.copy(ctx.home);
      this.group.position.set(this.origin.x, 0, this.origin.z + 0.75);
      this.dot.position.set(this.origin.x, 0.03, this.origin.z + 1.0);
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
    if (inputHappened && this.phase !== 'wait' && this.phase !== 'freeze') {
      this.phase = 'freeze';
      this.phaseTime = 0;
      this.nextAt = ctx.idleSec + IDLE_TRIGGER_SEC;
      this.dot.visible = false;
    }

    this.phaseTime += ctx.dt;
    if (this.phase === 'wait' && ctx.idleSec >= this.nextAt) {
      this.phase = 'chase';
      this.phaseTime = 0;
      this.dot.visible = true;
      this.pickTarget();
    } else if (this.phase === 'freeze' && this.phaseTime >= 1.1) {
      this.phase = 'wait';
      this.phaseTime = 0;
      this.nextAt = Math.max(this.nextAt, ctx.idleSec + IDLE_TRIGGER_SEC);
    }

    if (this.phase === 'chase' || this.phase === 'pounce') {
      // 红点移动：偶尔停住，剩下的时间沿直线朝目标窜，到了就换点。
      if (this.pauseIn > 0) {
        this.pauseIn -= ctx.dt;
      } else {
        this.retargetIn -= ctx.dt;
        const dx = this.target.x - this.dot.position.x;
        const dz = this.target.z - this.dot.position.z;
        const dist = Math.hypot(dx, dz);
        const stepLen = this.dotSpeed * ctx.dt;
        if (dist <= stepLen || this.retargetIn <= 0) {
          this.pickTarget();
        } else {
          this.dot.position.x += (dx / dist) * stepLen;
          this.dot.position.z += (dz / dist) * stepLen;
        }
      }
      // 光晕一呼一吸，让红点更显眼。
      this.haloMat.opacity = 0.32 + Math.sin(ctx.elapsed * 9) * 0.12;
      this.dot.scale.setScalar(1 + Math.sin(ctx.elapsed * 12) * 0.08);

      // 猫跟着红点追，但幅度收一些，避免整个身子跑出画面。
      const followX = (this.dot.position.x - this.origin.x) * 0.72;
      const followZ = (this.dot.position.z - this.origin.z - 0.75) * 0.45;
      this.home.x += (this.origin.x + followX - this.home.x) * Math.min(1, ctx.dt * 3.2);
      this.home.z += (this.origin.z + followZ - this.home.z) * Math.min(1, ctx.dt * 2.6);
      const distance = Math.hypot(this.dot.position.x - this.home.x, this.dot.position.z - this.home.z);

      if (this.phase === 'chase' && distance < POUNCE_DIST) {
        this.phase = 'pounce';
        this.phaseTime = 0;
        // 左右爪轮流扑，扑空次数多了红点会「故意」跳得更远。
        this.pounceSide = this.misses % 2 === 0 ? 'R' : 'L';
        this.misses += 1;
      }
      if (this.phase === 'pounce' && this.phaseTime >= POUNCE_SEC) {
        this.phase = 'chase';
        this.phaseTime = 0;
        this.pickTarget();
      }
      // 小跑起伏。
      this.home.y = Math.abs(Math.sin(ctx.elapsed * 8)) * 0.022;
    } else {
      this.home.y *= 0.85;
    }
    // 引擎每帧读 ctx.home 计算 catRoot.position；只改自己的副本猫不会动。
    ctx.home.copy(this.home);
  }

  /** 扑击时朝红点方向伸爪，平时轻微张开。 */
  public pawTarget(side: 'L' | 'R'): THREE.Vector3 | null {
    if (!this.enabled || (this.phase !== 'chase' && this.phase !== 'pounce')) return null;
    const dir = side === 'L' ? -1 : 1;
    const pounce = this.phase === 'pounce' && side === this.pounceSide
      ? smooth(this.phaseTime / POUNCE_SEC)
      : 0;
    this.pawOut.set(
      this.home.x + dir * (0.36 + pounce * 0.28),
      0.42 + pounce * 0.20,
      this.home.z + 0.42 + pounce * 0.45,
    );
    return this.pawOut;
  }

  /** 全程死盯红点。 */
  public gazeTarget(): THREE.Vector3 | null {
    if (!this.enabled || this.phase === 'wait' || this.phase === 'freeze') return null;
    this.gazeOut.copy(this.dot.position);
    return this.gazeOut;
  }
}
