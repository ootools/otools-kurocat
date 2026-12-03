/**
 * OTools 插件新增场景：小猫趁主人不在，用爪子拨桌上的毛线球玩。
 *
 * 行为契约：
 *  - 鼠标键盘持续无输入 → 每隔一会儿伸爪拨一下毛线球，球滚动、弹跳、缠线跟着转；
 *  - 左右爪交替，每次球滚开后再慢慢滚回原位；
 *  - 一旦检测到真实键鼠输入 → 立刻缩回爪子、球停住（假装没在玩）；
 *  - 再次空闲 → 换另一只爪继续。
 *
 * 实现 SceneExtension：借用引擎真实猫爪 / 视线 / 帧循环；毛线球是程序化
 * Three.js 几何（球体 + 缠绕线 + 松脱线尾），桌面复用 DeskProp。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';
import { DeskProp } from './deskProp';

/** 空闲多久开始玩（秒）。 */
const IDLE_TRIGGER_SEC = 4.5;
/** 两次玩耍之间的间隔（秒）。 */
const PLAY_INTERVAL_SEC = 2.2;
/** 伸爪到球的时长（秒），这段里球不动。 */
const REACH_SEC = 0.45;
/** 拨球动作时长（秒）。 */
const BAT_SEC = 0.35;
/** 球滚动时长（秒）。 */
const ROLL_SEC = 1.30;
/** 球滚回原位时长（秒）。 */
const RESET_SEC = 0.75;
/** 被发现后僵住装无辜的时长（秒）。 */
const FREEZE_SEC = 1.1;
/** 球半径。 */
const BALL_R = 0.17;
/** 一次拨球后沿 X 滚开的距离。 */
const ROLL_DISTANCE = 0.72;

type Phase = 'wait' | 'reach' | 'bat' | 'roll' | 'freeze' | 'reset';

function smooth(u: number): number {
  const x = Math.max(0, Math.min(1, u));
  return x * x * (3 - 2 * x);
}

export class YarnScene implements SceneExtension {
  private readonly desk = new DeskProp();
  private readonly group = new THREE.Group();
  private readonly ball = new THREE.Group();
  private readonly shadow: THREE.Mesh;
  private readonly shadowMat: THREE.MeshBasicMaterial;
  private readonly ballMaterials: THREE.Material[] = [];
  private readonly home = new THREE.Vector3();
  private readonly ballHome = new THREE.Vector3();
  private readonly ballPos = new THREE.Vector3();
  private readonly pawOut = new THREE.Vector3();
  private readonly gazeOut = new THREE.Vector3();
  private readonly restPawL = new THREE.Vector3();
  private readonly restPawR = new THREE.Vector3();
  private attached = false;
  private pendingEnable = false;
  private enabled = false;

  private phase: Phase = 'wait';
  private phaseTime = 0;
  private nextPlayAt = IDLE_TRIGGER_SEC;
  private lastInputTick = -1;
  /** 本次拨球用哪只爪；每次玩完换手。 */
  private side: 'L' | 'R' = 'R';
  /** 球被拨开的方向：右爪向左拨(-1)，左爪向右拨(+1)。 */
  private rollDir = -1;
  /** 球沿 X 相对原位的偏移。 */
  private rollX = 0;
  private ballY = 0;
  private opacity = 1;

  constructor() {
    const yarnMat = new THREE.MeshBasicMaterial({ color: '#e87aa6' });
    const wrapMat = new THREE.MeshBasicMaterial({ color: '#c4527f' });
    const tailMat = new THREE.MeshBasicMaterial({ color: '#f09ab9' });
    const needleMat = new THREE.MeshBasicMaterial({ color: '#d9dde8' });
    this.ballMaterials.push(yarnMat, wrapMat, tailMat, needleMat);

    // 毛线球主体
    const core = new THREE.Mesh(new THREE.SphereGeometry(BALL_R, 28, 20), yarnMat);
    this.ball.add(core);
    // 缠绕线：几圈不同朝向的细环，滚动时跟着球一起转
    const wrapSpecs: Array<[number, number, number]> = [
      [0, 0, 0], [Math.PI / 2.6, 0.3, 0], [0, Math.PI / 2.4, 0.4],
    ];
    for (const [rx, ry, rz] of wrapSpecs) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(BALL_R * 0.99, 0.012, 8, 32), wrapMat);
      ring.rotation.set(rx, ry, rz);
      this.ball.add(ring);
    }
    // 松脱的线尾：几段直线拼成一条弧
    const tailCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(BALL_R * 0.85, -0.02, 0.02),
      new THREE.Vector3(BALL_R * 1.5, -0.06, 0.10),
      new THREE.Vector3(BALL_R * 2.1, -0.10, -0.04),
      new THREE.Vector3(BALL_R * 2.6, -0.02, -0.14),
    ]);
    const tail = new THREE.Mesh(new THREE.TubeGeometry(tailCurve, 18, 0.010, 6, false), tailMat);
    this.ball.add(tail);
    // 插在球上的毛线针
    const needle = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, BALL_R * 2.6, 8), needleMat);
    needle.rotation.z = Math.PI / 2.7;
    needle.position.set(0.02, BALL_R * 0.55, -0.03);
    this.ball.add(needle);

    this.group.add(this.ball);

    this.shadowMat = new THREE.MeshBasicMaterial({
      color: '#1d2b3a', transparent: true, opacity: 0.26, depthWrite: false,
    });
    this.shadow = new THREE.Mesh(new THREE.CircleGeometry(BALL_R * 1.5, 24), this.shadowMat);
    this.shadow.rotation.x = -Math.PI / 2;
    this.shadow.position.y = 0.004;
    this.group.add(this.shadow);

    this.group.visible = false;
    this.group.renderOrder = 26;
  }

  public setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) {
      this.group.visible = false;
      this.desk.setVisible(false);
      this.phase = 'wait';
      this.phaseTime = 0;
    } else if (!this.attached) {
      this.pendingEnable = true;
    } else {
      this.group.visible = true;
      this.desk.setVisible(true);
      this.phase = 'wait';
      this.phaseTime = 0;
      this.rollX = 0;
      this.ballY = 0;
      this.opacity = 1;
      this.lastInputTick = -1;
      this.nextPlayAt = IDLE_TRIGGER_SEC;
      this.applyBallTransform();
    }
  }

  public isEnabled(): boolean { return this.enabled; }

  public active(): boolean {
    return this.enabled && (this.phase === 'reach' || this.phase === 'bat' || this.phase === 'roll'
      || this.phase === 'freeze' || this.phase === 'reset');
  }

  public hideDesk(): boolean { return this.enabled; }

  public step(ctx: SceneExtensionContext): void {
    if (!this.attached) {
      this.attached = true;
      this.home.copy(ctx.home);
      this.ballHome.set(this.home.x + 0.40, 0, this.home.z + 1.03);
      this.ballPos.copy(this.ballHome);
      this.restPawR.set(this.home.x + 0.28, 0.34, this.home.z + 0.62);
      this.restPawL.set(this.home.x - 0.28, 0.34, this.home.z + 0.62);
      this.desk.placeAt(this.home);
      ctx.scene.add(this.desk.group);
      ctx.scene.add(this.group);
      this.applyBallTransform();
      if (this.pendingEnable) {
        this.pendingEnable = false;
        this.setEnabled(true);
      }
      return;
    }
    if (!this.enabled) return;

    const inputHappened = this.lastInputTick >= 0 && ctx.inputTick !== this.lastInputTick;
    this.lastInputTick = ctx.inputTick;
    if (inputHappened) {
      this.nextPlayAt = ctx.idleSec + IDLE_TRIGGER_SEC;
      if (this.phase === 'reach' || this.phase === 'bat' || this.phase === 'roll' || this.phase === 'reset') {
        this.phase = 'freeze';
        this.phaseTime = 0;
      }
    }

    this.phaseTime += ctx.dt;

    switch (this.phase) {
      case 'wait':
        if (ctx.idleSec >= this.nextPlayAt) {
          // 换手：右爪把球往左拨，左爪往右拨。
          this.side = this.side === 'R' ? 'L' : 'R';
          this.rollDir = this.side === 'R' ? -1 : 1;
          this.phase = 'reach';
          this.phaseTime = 0;
        }
        break;
      case 'reach':
        // 爪子伸到球边，球不动。
        if (this.phaseTime >= REACH_SEC) {
          this.phase = 'bat';
          this.phaseTime = 0;
        }
        break;
      case 'bat': {
        const u = Math.min(1, this.phaseTime / BAT_SEC);
        this.rollX = this.rollDir * ROLL_DISTANCE * 0.18 * smooth(u);
        this.ballY = 0.06 * Math.sin(Math.PI * u);
        if (u >= 1) {
          this.phase = 'roll';
          this.phaseTime = 0;
        }
        break;
      }
      case 'roll': {
        const u = Math.min(1, this.phaseTime / ROLL_SEC);
        this.rollX = this.rollDir * ROLL_DISTANCE * (0.18 + 0.82 * smooth(u));
        // 滚动中带两下轻微弹跳。
        this.ballY = Math.abs(Math.sin(u * Math.PI * 2.2)) * 0.11 * (1 - u * 0.6);
        if (u >= 1) {
          this.phase = 'reset';
          this.phaseTime = 0;
        }
        break;
      }
      case 'reset': {
        const u = Math.min(1, this.phaseTime / RESET_SEC);
        const from = this.rollDir * ROLL_DISTANCE;
        this.rollX = from * (1 - smooth(u));
        this.ballY = 0.03 * Math.sin(Math.PI * u);
        if (u >= 1) {
          this.rollX = 0;
          this.ballY = 0;
          this.phase = 'wait';
          this.phaseTime = 0;
          this.nextPlayAt = ctx.idleSec + PLAY_INTERVAL_SEC;
        }
        break;
      }
      case 'freeze':
        // 球停住装无辜，保持当前位置。
        if (this.phaseTime >= FREEZE_SEC) {
          this.phase = 'reset';
          this.phaseTime = 0;
        }
        break;
    }
    this.applyBallTransform();
  }

  private applyBallTransform(): void {
    this.ballPos.set(this.ballHome.x + this.rollX, this.ballHome.y + this.ballY + BALL_R, this.ballHome.z);
    this.ball.position.copy(this.ballPos);
    // 沿 X 滚动 → 绕 Z 轴转，方向跟位移相反。
    this.ball.rotation.z = -this.rollX / BALL_R;
    this.ball.rotation.y += 0; // 保留朝向，缠线随 Z 轴一起转
    for (const mat of this.ballMaterials) {
      mat.transparent = this.opacity < 1;
      mat.opacity = this.opacity;
    }
    this.shadow.position.set(this.ballPos.x, 0.004, this.ballPos.z);
    this.shadowMat.opacity = 0.26 * this.opacity * (1 - Math.min(1, Math.abs(this.rollX) / (ROLL_DISTANCE * 2)));
  }

  /** 拨球时伸对应侧的爪子；reach 先到位、bat 再推球，roll 起就缩回。 */
  public pawTarget(side: 'L' | 'R'): THREE.Vector3 | null {
    if (!this.enabled || side !== this.side) return null;
    if (this.phase !== 'reach' && this.phase !== 'bat') return null;
    const reach = this.phase === 'reach' ? smooth(this.phaseTime / REACH_SEC) : 1;
    const rest = side === 'R' ? this.restPawR : this.restPawL;
    // 爪子落在球「来的那一侧」（与滚动方向相反），别穿进球心。
    const contactX = this.ballPos.x - this.rollDir * BALL_R * 0.55;
    const contactY = this.ballPos.y + BALL_R * 0.25;
    const contactZ = this.ballPos.z - BALL_R * 0.55;
    this.pawOut.set(
      THREE.MathUtils.lerp(rest.x, contactX, reach),
      THREE.MathUtils.lerp(rest.y, contactY, reach),
      THREE.MathUtils.lerp(rest.z, contactZ, reach),
    );
    return this.pawOut;
  }

  /** 玩球时盯着球；被发现后交还默认看鼠标。 */
  public gazeTarget(): THREE.Vector3 | null {
    if (!this.enabled) return null;
    if (this.phase !== 'reach' && this.phase !== 'bat' && this.phase !== 'roll') return null;
    return this.gazeOut.copy(this.ballPos);
  }

  public dispose(): void {
    this.group.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      mesh.geometry?.dispose();
    });
    for (const mat of this.ballMaterials) mat.dispose();
    this.shadowMat.dispose();
    this.desk.dispose();
    this.group.clear();
  }
}
