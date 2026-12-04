/**
 * OTools 插件新增场景：小猫在池塘边钓鱼。
 *
 * 行为契约（用户明确要求）：
 *  - 空闲一段时间后架竿；等待时间比其它场景长很多（14~20 秒），浮漂轻浮、水波扩散；
 *  - 鱼咬钩 → 抬竿 → 五种不同的鱼轮流上钩 → 鱼沿抛物线飞进鱼篓并留在篓里，
 *    一篓最多五条，钓满后展示一会儿再换一批；
 *  - 中途真实键鼠输入 → 收竿装无辜，已钓到的鱼留在篓里，再次空闲继续。
 *
 * 水面 / 鱼竿 / 鱼篓 / 鱼全部是程序化 Three.js 几何，不引入外部资源，
 * 也不改上游引擎渲染代码；猫握竿的爪子和看向浮漂的视线用 SceneExtension 回调借用。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';

/** 空闲多久开始架竿（秒）。 */
const IDLE_TRIGGER_SEC = 5.5;
/** 抛竿 / 咬钩 / 抬竿 / 送鱼 / 收竿的时长（秒）。 */
const CAST_SEC = 0.9;
const BITE_SEC = 1.1;
const PULL_SEC = 1.35;
const CARRY_SEC = 0.95;
const REST_SEC = 2.2;
/** 每次等待咬钩的基准时长（秒），用户要求「时间长点」。 */
const WAIT_MIN_SEC = 14;
const WAIT_VAR_SEC = 6;
/** 鱼篓容量。 */
const BASKET_CAPACITY = 5;

type Phase = 'wait' | 'cast' | 'waitBite' | 'bite' | 'pull' | 'carry' | 'rest' | 'freeze';

interface FishSpec {
  name: string;
  color: string;
  belly: string;
  fin: string;
  scale: number;
  spikes?: boolean;
}

const FISH_KINDS: FishSpec[] = [
  { name: '金鱼', color: '#ff9a3c', belly: '#ffd9a0', fin: '#ff6a2a', scale: 0.95 },
  { name: '锦鲤', color: '#fff1e0', belly: '#ffc0b0', fin: '#ff7a6a', scale: 1.12 },
  { name: '蓝鱼', color: '#38a8dc', belly: '#a8e8ff', fin: '#2478bd', scale: 0.98 },
  { name: '粉鱼', color: '#ff8fc2', belly: '#ffdcec', fin: '#f2579c', scale: 0.9 },
  { name: '河豚', color: '#f0cf58', belly: '#fff1b4', fin: '#dca235', scale: 1.08, spikes: true },
];

function smooth(u: number): number {
  const x = Math.max(0, Math.min(1, u));
  return x * x * (3 - 2 * x);
}

/** 一条程序化小鱼：椭圆身体 + 尾巴 + 背鳍 + 眼睛，河豚多加一圈刺。 */
function makeFish(spec: FishSpec): THREE.Group {
  const group = new THREE.Group();
  const bodyMat = new THREE.MeshBasicMaterial({ color: spec.color });
  const bellyMat = new THREE.MeshBasicMaterial({ color: spec.belly });
  const finMat = new THREE.MeshBasicMaterial({ color: spec.fin });
  const eyeMat = new THREE.MeshBasicMaterial({ color: '#20242c' });

  const body = new THREE.Mesh(new THREE.SphereGeometry(0.15, 18, 12), bodyMat);
  body.scale.set(1.25, 0.8, 0.62);
  group.add(body);
  const belly = new THREE.Mesh(new THREE.SphereGeometry(0.116, 16, 10), bellyMat);
  belly.scale.set(1.32, 0.52, 0.62);
  belly.position.y = -0.045;
  group.add(belly);

  const tail = new THREE.Mesh(new THREE.ConeGeometry(0.115, 0.19, 12), finMat);
  tail.rotation.z = Math.PI / 2;
  tail.position.x = -0.23;
  group.add(tail);
  const dorsal = new THREE.Mesh(new THREE.ConeGeometry(0.075, 0.13, 10), finMat);
  dorsal.position.set(0.02, 0.13, 0);
  group.add(dorsal);
  const eye = new THREE.Mesh(new THREE.SphereGeometry(0.022, 8, 8), eyeMat);
  eye.position.set(0.13, 0.035, 0.075);
  group.add(eye);
  const eye2 = eye.clone();
  eye2.position.z = -0.075;
  group.add(eye2);

  if (spec.spikes) {
    for (let i = 0; i < 8; i++) {
      const angle = (i / 8) * Math.PI * 2;
      const spike = new THREE.Mesh(new THREE.ConeGeometry(0.022, 0.085, 6), finMat);
      spike.position.set(Math.cos(angle) * 0.13, Math.sin(angle) * 0.11 + 0.02, 0);
      spike.rotation.z = angle - Math.PI / 2;
      group.add(spike);
    }
  }
  group.scale.setScalar(spec.scale);
  return group;
}

export class FishingScene implements SceneExtension {
  private readonly group = new THREE.Group();
  private water!: THREE.Mesh;
  private readonly rod = new THREE.Group();
  private readonly rodMat = new THREE.MeshBasicMaterial({ color: '#8a5a34' });
  private readonly lineMat = new THREE.LineBasicMaterial({ color: '#e8f2f8', transparent: true, opacity: 0.85 });
  private readonly lineGeo = new THREE.BufferGeometry();
  private readonly fishingLine = new THREE.Line(this.lineGeo, this.lineMat);
  private readonly bobber = new THREE.Group();
  private readonly rippleMats: THREE.MeshBasicMaterial[] = [];
  private readonly ripples: THREE.Mesh[] = [];
  private readonly basket = new THREE.Group();
  private readonly basketFish: THREE.Group[] = [];
  private readonly caughtFish: THREE.Group[] = [];
  private readonly home = new THREE.Vector3();
  private readonly rodHandle = new THREE.Vector3();
  private readonly rodTip = new THREE.Vector3();
  private readonly bobberPos = new THREE.Vector3();
  private readonly waterCenter = new THREE.Vector3();
  private readonly basketPos = new THREE.Vector3();
  private readonly pawOut = new THREE.Vector3();
  private readonly gazeOut = new THREE.Vector3();
  private readonly yAxis = new THREE.Vector3(0, 1, 0);
  private readonly tmp = new THREE.Vector3();
  private attached = false;
  private pendingEnable = false;
  private enabled = false;

  private phase: Phase = 'wait';
  private phaseTime = 0;
  private waitNeed = WAIT_MIN_SEC;
  private nextAt = IDLE_TRIGGER_SEC;
  private lastInputTick = -1;
  private fishIndex = 0;
  private caught = 0;

  constructor() {
    this.buildPond();
    this.buildRod();
    this.buildBasket();
    for (const spec of FISH_KINDS) {
      const inBasket = makeFish(spec);
      inBasket.visible = false;
      this.basketFish.push(inBasket);
      this.group.add(inBasket);
      const caughtOne = makeFish(spec);
      caughtOne.visible = false;
      this.caughtFish.push(caughtOne);
      this.group.add(caughtOne);
    }
    this.group.visible = false;
    this.group.renderOrder = 26;
  }

  private buildPond(): void {
    const waterMat = new THREE.MeshBasicMaterial({
      color: '#3d92b8', transparent: true, opacity: 0.86, depthWrite: false, side: THREE.DoubleSide,
    });
    const water = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 2.3), waterMat);
    water.rotation.x = -Math.PI / 2;
    this.water = water;
    this.group.add(water);

    // 岸边的石头和草：纯装饰，让池塘不是一块悬空的蓝色平面。
    const stoneMat = new THREE.MeshBasicMaterial({ color: '#9aa3a8' });
    const grassMat = new THREE.MeshBasicMaterial({ color: '#5d9e68' });
    for (let i = 0; i < 6; i++) {
      const stone = new THREE.Mesh(new THREE.DodecahedronGeometry(0.08 + (i % 3) * 0.025, 0), stoneMat);
      stone.position.set(-1.9 + i * 0.62, -0.02, 0.62 + (i % 2) * 0.12);
      stone.scale.y = 0.55;
      this.group.add(stone);
    }
    for (let i = 0; i < 7; i++) {
      const grass = new THREE.Mesh(new THREE.ConeGeometry(0.028, 0.22 + (i % 3) * 0.05, 5), grassMat);
      grass.position.set(-1.7 + i * 0.52, 0.09, 0.72);
      grass.rotation.z = (i % 2 ? 1 : -1) * 0.16;
      this.group.add(grass);
    }

    for (let i = 0; i < 3; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: '#d8f4ff', transparent: true, opacity: 0.5, depthWrite: false, side: THREE.DoubleSide,
      });
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.09, 0.105, 24), mat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.012 + i * 0.002;
      this.ripples.push(ring);
      this.rippleMats.push(mat);
      this.group.add(ring);
    }

    const red = new THREE.MeshBasicMaterial({ color: '#ef5350' });
    const white = new THREE.MeshBasicMaterial({ color: '#f7f9fb' });
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.045, 12, 10), red);
    tip.position.y = 0.07;
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.09, 10), white);
    stem.position.y = 0.01;
    this.bobber.add(tip, stem);
    this.group.add(this.bobber);
  }

  private buildRod(): void {
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.017, 1.15, 8), this.rodMat);
    shaft.position.y = 0.575;
    const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.024, 0.24, 10),
      new THREE.MeshBasicMaterial({ color: '#4c3524' }));
    grip.position.y = 0.1;
    this.rod.add(shaft, grip);
    this.group.add(this.rod);

    this.lineGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
    this.group.add(this.fishingLine);
  }

  private buildBasket(): void {
    const wicker = new THREE.MeshBasicMaterial({ color: '#b5854f' });
    const rim = new THREE.MeshBasicMaterial({ color: '#8a6238' });
    const shell = new THREE.Mesh(new THREE.CylinderGeometry(0.31, 0.25, 0.40, 18, 1, true), wicker);
    shell.position.y = 0.20;
    const bottom = new THREE.Mesh(new THREE.CircleGeometry(0.25, 18), rim);
    bottom.rotation.x = -Math.PI / 2;
    bottom.position.y = 0.006;
    this.basket.add(shell, bottom);
    for (let i = 0; i < 4; i++) {
      const band = new THREE.Mesh(new THREE.TorusGeometry(0.26 + i * 0.014, 0.012, 6, 20), rim);
      band.rotation.x = Math.PI / 2;
      band.position.y = 0.07 + i * 0.09;
      this.basket.add(band);
    }
    const lip = new THREE.Mesh(new THREE.TorusGeometry(0.31, 0.022, 8, 22), rim);
    lip.rotation.x = Math.PI / 2;
    lip.position.y = 0.40;
    this.basket.add(lip);
    this.group.add(this.basket);
  }

  public setEnabled(on: boolean): void {
    const was = this.enabled;
    this.enabled = Boolean(on);
    if (!this.enabled) {
      this.group.visible = false;
      this.phase = 'wait';
      this.phaseTime = 0;
      for (const fish of this.caughtFish) fish.visible = false;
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
    this.caught = 0;
    this.fishIndex = 0;
    for (const fish of this.basketFish) fish.visible = false;
    for (const fish of this.caughtFish) fish.visible = false;
  }

  private placeProps(): void {
    this.waterCenter.set(this.home.x - 0.35, 0, this.home.z + 1.75);
    this.basketPos.set(this.home.x - 1.00, 0, this.home.z + 0.60);
    this.rodHandle.set(this.home.x - 0.46, 0.52, this.home.z + 0.40);
    this.bobberPos.set(this.home.x - 0.62, 0.03, this.home.z + 1.70);
    // 道具都以 home 为锚点摆放；水面与鱼篓各自平移到猫前方。
    this.water.position.copy(this.waterCenter);
    this.basket.position.copy(this.basketPos);
    for (const fish of this.basketFish) fish.position.copy(this.basketPos);
    this.updateRod(0);
    this.updateLine();
    this.updateBobber(0);
  }

  private updateRod(pull: number): void {
    // 竿柄固定在左爪附近，竿尖随阶段前后摆：咬钩下压、抬竿上扬。
    // 竿尖往左前方伸，露出猫身轮廓；否则透视下整根竿会被猫挡成一截短棍。
    const tipX = this.bobberPos.x - 0.18;
    const tipZ = this.bobberPos.z - 0.24;
    const tipY = 0.95 - pull * 0.42;
    this.rod.position.copy(this.rodHandle);
    this.tmp.set(tipX - this.rodHandle.x, tipY - this.rodHandle.y, tipZ - this.rodHandle.z);
    const length = this.tmp.length();
    this.tmp.normalize();
    this.rod.quaternion.setFromUnitVectors(this.yAxis, this.tmp);
    this.rod.scale.y = length / 1.15;
    this.rodTip.set(tipX, tipY, tipZ);
  }

  private updateLine(): void {
    const attr = this.lineGeo.getAttribute('position') as THREE.BufferAttribute;
    attr.setXYZ(0, this.rodTip.x, this.rodTip.y, this.rodTip.z);
    attr.setXYZ(1, this.bobberPos.x, this.bobberPos.y, this.bobberPos.z);
    attr.needsUpdate = true;
    this.lineGeo.computeBoundingSphere();
  }

  private updateBobber(t: number): void {
    this.bobber.position.copy(this.bobberPos);
    for (let i = 0; i < this.ripples.length; i++) {
      const phase = (t * 0.55 + i / this.ripples.length) % 1;
      const ripple = this.ripples[i];
      ripple.position.x = this.bobberPos.x;
      ripple.position.z = this.bobberPos.z;
      ripple.scale.setScalar(0.5 + phase * 3.2);
      this.rippleMats[i].opacity = 0.42 * (1 - phase);
    }
  }

  private applyFishInBasket(): void {
    for (let i = 0; i < this.basketFish.length; i++) {
      const fish = this.basketFish[i];
      fish.visible = i < this.caught;
      if (!fish.visible) continue;
      fish.position.set(
        this.basketPos.x + Math.sin(i * 2.1) * 0.09,
        0.16 + (i % 3) * 0.075,
        this.basketPos.z + Math.cos(i * 1.7) * 0.07,
      );
      fish.rotation.set(0.2 + i * 0.3, i * 0.9, (i % 2 ? 1 : -1) * 0.25);
    }
  }

  public step(ctx: SceneExtensionContext): void {
    if (!this.attached) {
      this.attached = true;
      this.home.copy(ctx.home);
      this.placeProps();
      ctx.scene.add(this.group);
      this.applyFishInBasket();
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
      // 被发现：收竿装无辜，已钓到的鱼仍在篓里。
      this.phase = 'freeze';
      this.phaseTime = 0;
      this.nextAt = ctx.idleSec + IDLE_TRIGGER_SEC;
      for (const fish of this.caughtFish) fish.visible = false;
    }

    this.phaseTime += ctx.dt;
    let pull = 0;
    switch (this.phase) {
      case 'wait':
        if (ctx.idleSec >= this.nextAt) {
          this.phase = 'cast';
          this.phaseTime = 0;
          this.waitNeed = WAIT_MIN_SEC + Math.random() * WAIT_VAR_SEC;
        }
        break;
      case 'cast': {
        const u = smooth(this.phaseTime / CAST_SEC);
        this.bobberPos.set(
          THREE.MathUtils.lerp(this.rodTip.x, this.home.x - 0.62, u),
          THREE.MathUtils.lerp(this.rodTip.y, 0.03, u),
          THREE.MathUtils.lerp(this.rodTip.z, this.home.z + 1.70, u),
        );
        if (u >= 1) {
          this.phase = 'waitBite';
          this.phaseTime = 0;
        }
        break;
      }
      case 'waitBite':
        this.bobberPos.y = 0.03 + Math.sin(ctx.elapsed * 2.2) * 0.012;
        if (this.phaseTime >= this.waitNeed) {
          this.phase = 'bite';
          this.phaseTime = 0;
        }
        break;
      case 'bite': {
        const u = smooth(this.phaseTime / BITE_SEC);
        this.bobberPos.y = 0.03 - 0.10 * u;
        pull = 0.55 * u;
        if (u >= 1) {
          this.phase = 'pull';
          this.phaseTime = 0;
          this.caughtFish[this.fishIndex].visible = true;
        }
        break;
      }
      case 'pull': {
        const u = smooth(this.phaseTime / PULL_SEC);
        pull = 0.55 + 0.45 * u;
        const fish = this.caughtFish[this.fishIndex];
        fish.position.set(
          THREE.MathUtils.lerp(this.bobberPos.x, this.bobberPos.x + 0.1, u),
          THREE.MathUtils.lerp(-0.02, 0.62, u),
          THREE.MathUtils.lerp(this.bobberPos.z, this.bobberPos.z - 0.18, u),
        );
        fish.rotation.set(0, -0.5 + u * 0.8, -0.4 + u * 0.9);
        this.bobberPos.y = -0.02 + 0.05 * u;
        if (u >= 1) {
          this.phase = 'carry';
          this.phaseTime = 0;
        }
        break;
      }
      case 'carry': {
        const u = smooth(this.phaseTime / CARRY_SEC);
        const fish = this.caughtFish[this.fishIndex];
        const from = this.tmp.set(this.bobberPos.x, 0.62, this.bobberPos.z - 0.18);
        fish.position.set(
          THREE.MathUtils.lerp(from.x, this.basketPos.x, u),
          THREE.MathUtils.lerp(from.y, 0.25, u) + Math.sin(Math.PI * u) * 0.42,
          THREE.MathUtils.lerp(from.z, this.basketPos.z, u),
        );
        fish.rotation.set(u * 2.4, u * 4.2, 0.5 + u * 1.2);
        pull = 1 - u;
        if (u >= 1) {
          fish.visible = false;
          this.caught = Math.min(BASKET_CAPACITY, this.caught + 1);
          this.applyFishInBasket();
          this.fishIndex = (this.fishIndex + 1) % FISH_KINDS.length;
          this.phase = 'rest';
          this.phaseTime = 0;
        }
        break;
      }
      case 'rest':
        pull = 0;
        if (this.phaseTime >= REST_SEC) {
          if (this.caught >= BASKET_CAPACITY) {
            this.resetRound();
            this.nextAt = ctx.idleSec + 4;
          } else {
            this.phase = 'cast';
            this.phaseTime = 0;
          }
        }
        break;
      case 'freeze':
        pull = 0;
        if (this.phaseTime >= 1.2) {
          this.phase = 'wait';
          this.phaseTime = 0;
          this.nextAt = Math.max(this.nextAt, ctx.idleSec + IDLE_TRIGGER_SEC);
        }
        break;
    }

    this.updateRod(pull);
    this.updateLine();
    this.updateBobber(ctx.elapsed);
  }

  /** 左爪握竿：抛竿与抬竿时伸出去，等待时轻握竿柄。 */
  public pawTarget(side: 'L' | 'R'): THREE.Vector3 | null {
    if (side !== 'L' || !this.enabled || this.phase === 'wait' || this.phase === 'freeze') return null;
    this.pawOut.copy(this.rodHandle);
    this.pawOut.y += 0.02;
    return this.pawOut;
  }

  /** 猫盯着浮漂看；鱼上钩后跟着鱼走。 */
  public gazeTarget(): THREE.Vector3 | null {
    if (!this.enabled || this.phase === 'wait' || this.phase === 'freeze') return null;
    const fish = this.caughtFish[this.fishIndex];
    if ((this.phase === 'pull' || this.phase === 'carry') && fish.visible) {
      this.gazeOut.copy(fish.position);
    } else {
      this.gazeOut.copy(this.bobberPos);
    }
    return this.gazeOut;
  }
}
