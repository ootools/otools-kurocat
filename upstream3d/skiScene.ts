/**
 * OTools 插件新增场景：小猫滑雪。
 *
 * 雪坡从远向近滚动，六种障碍（松树 / 岩石 / 雪人 / 旗门 / 冰柱 / 木箱）随机落下；
 * 猫会自己判断最近的威胁并左右闪避，撞上就翻滚溅雪，随后继续滑。滑速随时间加快。
 * 场景道具全部是程序化 Three.js 几何，不引入外部资源；猫的左右移动沿用
 * SceneExtensionContext.home（引擎随后算 catRoot.position），不改上游渲染代码。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';

/** 空闲多久开始滑（秒）。 */
const IDLE_TRIGGER_SEC = 5;
/** 一轮滑行时长（秒）；到点后收场休息，再重新来一轮。 */
const RUN_SEC = 26;
const FINISH_SEC = 2.5;
/** 障碍从远处到猫面前的距离与初始速度（世界单位/秒）。 */
const SPAWN_Z = 3.4;
const DESPAWN_Z = -0.5;
const BASE_SPEED = 2.35;
/** 左右闪避的最大幅度与触发距离。 */
const DODGE_RANGE = 0.82;
const THREAT_X = 0.46;
const THREAT_Z_NEAR = 2.6;
/** 撞击判定半径补偿。 */
const HIT_PAD = 0.17;

type Phase = 'wait' | 'ski' | 'crash' | 'finish' | 'freeze';
type ObstacleKind = 'pine' | 'rock' | 'snowman' | 'gate' | 'ice' | 'crate';

interface Obstacle {
  kind: ObstacleKind;
  group: THREE.Group;
  radius: number;
  passed: boolean;
}

const KINDS: ObstacleKind[] = ['pine', 'rock', 'snowman', 'gate', 'ice', 'crate'];

function mat(color: string, opaque = true): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color,
    transparent: !opaque,
    opacity: opaque ? 1 : 0.78,
    depthWrite: opaque,
  });
}

/** 六种障碍的程序化几何；都返回以地面 y=0 为基准的 Group。 */
function makeObstacle(kind: ObstacleKind): { group: THREE.Group; radius: number } {
  const group = new THREE.Group();
  let radius = 0.24;
  if (kind === 'pine') {
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 0.20, 8), mat('#7a5334'));
    trunk.position.y = 0.10;
    const lower = new THREE.Mesh(new THREE.ConeGeometry(0.24, 0.42, 10), mat('#2f7d54'));
    lower.position.y = 0.38;
    const upper = new THREE.Mesh(new THREE.ConeGeometry(0.18, 0.34, 10), mat('#3a9462'));
    upper.position.y = 0.63;
    const snow = new THREE.Mesh(new THREE.ConeGeometry(0.13, 0.12, 10), mat('#f2f8fc'));
    snow.position.y = 0.83;
    group.add(trunk, lower, upper, snow);
    radius = 0.27;
  } else if (kind === 'rock') {
    const rock = new THREE.Mesh(new THREE.DodecahedronGeometry(0.22, 0), mat('#87949e'));
    rock.position.y = 0.17;
    rock.scale.set(1.15, 0.8, 0.9);
    rock.rotation.set(0.3, 0.6, 0.2);
    const cap = new THREE.Mesh(new THREE.SphereGeometry(0.17, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2), mat('#eef6fa'));
    cap.position.y = 0.25;
    cap.scale.y = 0.35;
    group.add(rock, cap);
    radius = 0.25;
  } else if (kind === 'snowman') {
    const body = new THREE.Mesh(new THREE.SphereGeometry(0.17, 14, 10), mat('#f6fbfd'));
    body.position.y = 0.17;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.12, 14, 10), mat('#f6fbfd'));
    head.position.y = 0.41;
    const nose = new THREE.Mesh(new THREE.ConeGeometry(0.025, 0.11, 8), mat('#ee8a3c'));
    nose.rotation.x = Math.PI / 2;
    nose.position.set(0, 0.41, 0.14);
    const hat = new THREE.Mesh(new THREE.CylinderGeometry(0.095, 0.095, 0.12, 12), mat('#34404d'));
    hat.position.y = 0.55;
    const brim = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 0.018, 14), mat('#34404d'));
    brim.position.y = 0.49;
    group.add(body, head, nose, hat, brim);
    radius = 0.26;
  } else if (kind === 'gate') {
    const poleMat = mat('#42556b');
    for (const side of [-1, 1]) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.48, 8), poleMat);
      pole.position.set(side * 0.26, 0.24, 0);
      const flag = new THREE.Mesh(new THREE.PlaneGeometry(0.20, 0.12), mat(side < 0 ? '#ef5350' : '#3f8fe0'));
      flag.position.set(side * 0.15, 0.40, 0);
      group.add(pole, flag);
    }
    radius = 0.30;
  } else if (kind === 'ice') {
    const spike = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.60, 6), mat('#8ed6ec', false));
    spike.position.y = 0.30;
    const shard = new THREE.Mesh(new THREE.ConeGeometry(0.085, 0.40, 5), mat('#b9ecf7', false));
    shard.position.set(0.13, 0.20, 0.04);
    shard.rotation.z = -0.22;
    group.add(spike, shard);
    radius = 0.23;
  } else {
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.30, 0.30), mat('#a87643'));
    box.position.y = 0.15;
    const strap = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.045, 0.32), mat('#6f4a2b'));
    strap.position.y = 0.16;
    strap.rotation.z = 0.5;
    group.add(box, strap);
    radius = 0.25;
  }
  return { group, radius };
}

export class SkiScene implements SceneExtension {
  private readonly group = new THREE.Group();
  private readonly snow = new THREE.Mesh();
  private readonly stripes: THREE.Mesh[] = [];
  private readonly stripeMats: THREE.MeshBasicMaterial[] = [];
  private readonly skis = new THREE.Group();
  private readonly spray: THREE.Mesh[] = [];
  private readonly sprayVel: THREE.Vector3[] = [];
  private readonly obstacles: Obstacle[] = [];
  private readonly home = new THREE.Vector3();
  private readonly origin = new THREE.Vector3();
  /** 引擎 homePos 引用：滑雪闪避必须写回它，猫身才会跟着左右挪。 */
  private homeRef: THREE.Vector3 | null = null;
  private readonly targetX = new THREE.Vector3();
  private readonly pawOut = new THREE.Vector3();
  private readonly gazeOut = new THREE.Vector3();
  private attached = false;
  private pendingEnable = false;
  private enabled = false;

  private phase: Phase = 'wait';
  private phaseTime = 0;
  private runTime = 0;
  private nextAt = IDLE_TRIGGER_SEC;
  private spawnIn = 0.8;
  private lastInputTick = -1;
  private speed = BASE_SPEED;
  private crashAnim = 0;
  private sprayLife = 0;

  constructor() {
    const snowMat = new THREE.MeshBasicMaterial({ color: '#eaf4fb', side: THREE.DoubleSide });
    const snow = new THREE.Mesh(new THREE.PlaneGeometry(4.8, 4.4), snowMat);
    snow.rotation.x = -Math.PI / 2;
    this.snow = snow;
    this.group.add(snow);

    // 雪道上的浅蓝标线：循环向猫移动，制造速度感。
    for (let i = 0; i < 7; i++) {
      const stripeMat = new THREE.MeshBasicMaterial({
        color: '#bcdcec', transparent: true, opacity: 0.55, depthWrite: false,
      });
      const stripe = new THREE.Mesh(new THREE.PlaneGeometry(0.045, 0.42), stripeMat);
      stripe.rotation.x = -Math.PI / 2;
      this.stripes.push(stripe);
      this.stripeMats.push(stripeMat);
      this.group.add(stripe);
    }

    const skiMat = mat('#d8574f');
    for (const side of [-1, 1]) {
      // 板子往镜头方向伸，超出猫身轮廓才看得见是在滑雪。
      const board = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.024, 0.78), skiMat);
      board.position.set(side * 0.18, 0.015, 0.30);
      const tip = new THREE.Mesh(new THREE.ConeGeometry(0.065, 0.14, 8), skiMat);
      tip.rotation.x = -Math.PI / 2;
      tip.position.set(side * 0.18, 0.02, -0.08);
      this.skis.add(board, tip);
    }
    this.group.add(this.skis);

    const sprayMat = new THREE.MeshBasicMaterial({
      color: '#ffffff', transparent: true, opacity: 0.8, depthWrite: false,
    });
    for (let i = 0; i < 14; i++) {
      const puff = new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 6), sprayMat.clone());
      puff.visible = false;
      this.spray.push(puff);
      this.sprayVel.push(new THREE.Vector3());
      this.group.add(puff);
    }

    this.group.visible = false;
    this.group.renderOrder = 26;
  }

  public setEnabled(on: boolean): void {
    const was = this.enabled;
    this.enabled = Boolean(on);
    if (!this.enabled) {
      this.group.visible = false;
      this.clearObstacles();
      this.phase = 'wait';
      this.phaseTime = 0;
      this.hideSpray();
      // 切走场景时归位，猫不会留在闪避到的位置。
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

  private clearObstacles(): void {
    for (const obstacle of this.obstacles) this.group.remove(obstacle.group);
    this.obstacles.length = 0;
  }

  private hideSpray(): void {
    for (const puff of this.spray) puff.visible = false;
    this.sprayLife = 0;
  }

  private resetRound(): void {
    this.phase = 'wait';
    this.phaseTime = 0;
    this.runTime = 0;
    this.nextAt = IDLE_TRIGGER_SEC;
    this.speed = BASE_SPEED;
    this.clearObstacles();
    this.hideSpray();
    this.home.copy(this.origin);
    this.targetX.copy(this.origin);
  }

  private placeProps(): void {
    this.snow.position.set(this.origin.x, 0, this.origin.z + 1.1);
    this.skis.position.set(this.origin.x, 0.005, this.origin.z + 0.05);
    this.targetX.copy(this.origin);
    for (let i = 0; i < this.stripes.length; i++) {
      const x = this.origin.x + (i % 2 === 0 ? -0.55 : 0.55);
      const z = this.origin.z - 0.3 + i * 0.6;
      this.stripes[i].position.set(x, 0.008, z);
    }
  }

  private spawnObstacle(pair = false): Obstacle {
    const kind = KINDS[Math.floor(Math.random() * KINDS.length)];
    const { group, radius } = makeObstacle(kind);
    // 与最近一个障碍拉开横向距离，保证总有路可躲；成对出现时一左一右留中间缺口。
    let x = this.origin.x + (Math.random() * 2 - 1) * 0.95;
    const last = this.obstacles[this.obstacles.length - 1];
    if (pair && last) {
      x = this.origin.x + (last.group.position.x >= this.origin.x ? -0.92 : 0.92);
    } else if (last && Math.abs(last.group.position.x - x) < 0.42) {
      x = this.origin.x + (x < this.origin.x ? -0.85 : 0.85);
    }
    group.position.set(x, 0, this.origin.z + (pair && last ? last.group.position.z : SPAWN_Z));
    group.rotation.y = (Math.random() - 0.5) * 0.6;
    this.group.add(group);
    const obstacle: Obstacle = { kind, group, radius, passed: false };
    this.obstacles.push(obstacle);
    return obstacle;
  }

  private burstSpray(): void {
    for (let i = 0; i < this.spray.length; i++) {
      const puff = this.spray[i];
      const angle = (i / this.spray.length) * Math.PI * 2;
      puff.visible = true;
      puff.position.set(
        this.home.x + Math.cos(angle) * 0.12,
        0.08 + Math.random() * 0.08,
        this.home.z + Math.sin(angle) * 0.1,
      );
      puff.scale.setScalar(0.6 + Math.random() * 0.9);
      this.sprayVel[i].set(Math.cos(angle) * (0.9 + Math.random()), 0.5 + Math.random() * 0.7, Math.sin(angle) * 0.7);
    }
    this.sprayLife = 1.1;
  }

  private updateSpray(dt: number): void {
    if (this.sprayLife <= 0) return;
    this.sprayLife -= dt;
    for (let i = 0; i < this.spray.length; i++) {
      const puff = this.spray[i];
      if (!puff.visible) continue;
      puff.position.addScaledVector(this.sprayVel[i], dt);
      this.sprayVel[i].y -= 2.2 * dt;
      const m = puff.material as THREE.MeshBasicMaterial;
      m.opacity = Math.max(0, this.sprayLife / 1.1) * 0.8;
      if (this.sprayLife <= 0) puff.visible = false;
    }
  }

  private updateObstacles(dt: number): void {
    this.spawnIn -= dt;
    if (this.spawnIn <= 0 && this.phase === 'ski') {
      this.spawnObstacle();
      // 偶尔左右各来一个，中间留一条缝：躲法从「单边让开」变成「找缺口穿过去」。
      if (Math.random() < 0.3) this.spawnObstacle(true);
      this.spawnIn = Math.max(0.30, 0.72 - this.runTime * 0.014) * (0.8 + Math.random() * 0.45);
    }
    for (let i = this.obstacles.length - 1; i >= 0; i--) {
      const obstacle = this.obstacles[i];
      obstacle.group.position.z -= this.speed * dt;
      obstacle.group.rotation.z = Math.sin(this.runTime * 3 + i) * 0.035;
      if (!obstacle.passed && obstacle.group.position.z <= this.origin.z + 0.12) {
        obstacle.passed = true;
        if (Math.abs(obstacle.group.position.x - this.home.x) < obstacle.radius + HIT_PAD) {
          this.phase = 'crash';
          this.phaseTime = 0;
          this.crashAnim = 1;
          this.burstSpray();
        }
      }
      if (obstacle.group.position.z < this.origin.z + DESPAWN_Z) {
        this.group.remove(obstacle.group);
        this.obstacles.splice(i, 1);
      }
    }
  }

  /** 自动闪避：盯住最近还没越过的障碍，横向让开；没有威胁就慢慢回中线。 */
  private updateDodge(): void {
    let threat: Obstacle | null = null;
    let best = Infinity;
    for (const obstacle of this.obstacles) {
      if (obstacle.passed) continue;
      const dz = obstacle.group.position.z - this.origin.z;
      if (dz < 0.1 || dz > THREAT_Z_NEAR) continue;
      if (dz < best) {
        best = dz;
        threat = obstacle;
      }
    }
    if (threat && Math.abs(threat.group.position.x - this.home.x) < THREAT_X) {
      const away = threat.group.position.x >= this.home.x ? -1 : 1;
      const want = this.origin.x + away * DODGE_RANGE;
      this.targetX.x = THREE.MathUtils.clamp(want, this.origin.x - DODGE_RANGE, this.origin.x + DODGE_RANGE);
    } else {
      this.targetX.x = THREE.MathUtils.lerp(this.targetX.x, this.origin.x, 0.035);
    }
  }

  private updateHome(dt: number, ctx: SceneExtensionContext): void {
    const follow = this.phase === 'crash' ? 0.06 : 0.13;
    this.home.x += (this.targetX.x - this.home.x) * Math.min(1, follow * dt * 60);
    const bob = this.phase === 'crash'
      ? -0.10 * Math.sin(Math.PI * Math.min(1, this.crashAnim))
      : 0.018 * Math.sin(ctx.elapsed * 9);
    this.home.y = bob;
    this.skis.position.x = this.home.x;
    for (let i = 0; i < this.stripes.length; i++) {
      const stripe = this.stripes[i];
      stripe.position.z -= this.speed * dt;
      if (stripe.position.z < this.origin.z - 0.5) {
        stripe.position.z = this.origin.z + 3.4;
      }
      this.stripeMats[i].opacity = 0.4 + 0.18 * Math.sin(ctx.elapsed * 2 + i);
    }
  }

  public step(ctx: SceneExtensionContext): void {
    if (!this.attached) {
      this.attached = true;
      this.homeRef = ctx.home;
      this.home.copy(ctx.home);
      this.origin.copy(ctx.home);
      this.placeProps();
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
      this.clearObstacles();
      this.hideSpray();
    }

    this.phaseTime += ctx.dt;
    switch (this.phase) {
      case 'wait':
        if (ctx.idleSec >= this.nextAt) {
          this.phase = 'ski';
          this.phaseTime = 0;
          this.runTime = 0;
          this.speed = BASE_SPEED;
          this.spawnIn = 0.4;
        }
        break;
      case 'ski':
        this.runTime += ctx.dt;
      // 越滑越快，最高约 2 倍起步速度。
      this.speed = BASE_SPEED + Math.min(2.2, this.runTime * 0.115);
        this.updateDodge();
        this.updateObstacles(ctx.dt);
        if (this.runTime >= RUN_SEC) {
          this.phase = 'finish';
          this.phaseTime = 0;
          this.clearObstacles();
        }
        break;
      case 'crash':
        this.updateObstacles(ctx.dt);
        if (this.crashAnim > 0) this.crashAnim = Math.max(0, this.crashAnim - ctx.dt * 1.6);
        if (this.phaseTime >= 1.0) {
          this.phase = 'ski';
          this.phaseTime = 0;
        }
        break;
      case 'finish':
        if (this.phaseTime >= FINISH_SEC) {
          this.resetRound();
          this.nextAt = ctx.idleSec + 4;
        }
        break;
      case 'freeze':
        if (this.phaseTime >= 1.2) {
          this.phase = 'wait';
          this.phaseTime = 0;
          this.nextAt = Math.max(this.nextAt, ctx.idleSec + IDLE_TRIGGER_SEC);
        }
        break;
    }
    this.updateHome(ctx.dt, ctx);
    this.updateSpray(ctx.dt);
    // 闪避/颠簸都要写回引擎 homePos，否则只有雪板和道具在动、猫不动。
    ctx.home.copy(this.home);
  }

  /** 双爪左右张开保持平衡；撞倒时爪子向外摊开。 */
  public pawTarget(side: 'L' | 'R'): THREE.Vector3 | null {
    if (!this.enabled || this.phase === 'wait' || this.phase === 'freeze') return null;
    const dir = side === 'L' ? -1 : 1;
    const lean = (this.targetX.x - this.home.x) * 0.4;
    this.pawOut.set(
      this.home.x + dir * (0.44 + (this.phase === 'crash' ? 0.12 : 0)) + lean,
      0.42 + (this.phase === 'crash' ? -0.16 : 0),
      this.home.z + 0.22,
    );
    return this.pawOut;
  }

  /** 视线看向前方最近的障碍，没有就看雪道。 */
  public gazeTarget(): THREE.Vector3 | null {
    if (!this.enabled || this.phase === 'wait' || this.phase === 'freeze') return null;
    let threat: Obstacle | null = null;
    let best = Infinity;
    for (const obstacle of this.obstacles) {
      if (obstacle.passed) continue;
      const dz = obstacle.group.position.z - this.origin.z;
      if (dz < 0.1 || dz >= best) continue;
      best = dz;
      threat = obstacle;
    }
    this.gazeOut.copy(threat ? threat.group.position : this.targetX);
    this.gazeOut.z = this.origin.z + 1.6;
    return this.gazeOut;
  }
}
