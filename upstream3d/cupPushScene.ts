/**
 * OTools 插件新增场景：小猫趁主人不在，偷偷把桌上的杯子往桌沿推。
 *
 * 行为契约（用户明确要求）：
 *  - 鼠标键盘持续无输入 → 每隔一会儿偷偷推一点点，杯子逐渐靠近桌沿；
 *  - 一旦检测到真实键鼠输入 → 立刻「假装没被发现」：缩回爪子、杯子停住；
 *  - 再次空闲 → 从停住的位置继续偷推；推到桌沿后杯子掉落，重新换一杯。
 *
 * 实现：实现引擎的 SceneExtension 接口，借用真实猫爪 / 头部视线 / 帧循环。
 * 杯子是程序化 Three.js 几何，不改上游渲染逻辑，也不外挂假动画。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';

/** 空闲多久开始偷推（秒）。 */
const IDLE_TRIGGER_SEC = 3.2;
/** 两次偷推之间的间隔（秒），让动作一顿一顿更「偷偷摸摸」。 */
const SNEAK_INTERVAL_SEC = 1.6;
/** 伸爪到杯子接触点的时长（秒）；这段里杯子完全不动。 */
const REACH_SEC = 0.42;
/** 爪子贴住杯子后单次偷推时长（秒）。 */
const SNEAK_PUSH_SEC = 0.55;
/** 被发现后僵住装无辜的时长（秒）。 */
const FREEZE_SEC = 1.1;
/** 每次偷推推进的世界坐标距离。 */
const PUSH_STEP = 0.115;
/** 杯子推到这个偏移就算到桌沿，开始掉落。 */
const EDGE_OFFSET = 0.46;

type Phase = 'wait' | 'reach' | 'sneak' | 'freeze' | 'tip' | 'fall' | 'reset';

function smooth(u: number): number {
  const x = Math.max(0, Math.min(1, u));
  return x * x * (3 - 2 * x);
}

export class CupPushScene implements SceneExtension {
  /** 桌面道具：切入本场景时替换掉上游的键盘鼠标。 */
  private readonly table = new THREE.Group();
  private readonly tableMaterials: THREE.Material[] = [];
  private readonly group = new THREE.Group();
  private readonly cup = new THREE.Group();
  private readonly shadow: THREE.Mesh;
  private readonly shadowMat: THREE.MeshBasicMaterial;
  private readonly cupMaterials: THREE.Material[] = [];
  private readonly home = new THREE.Vector3();
  private readonly start = new THREE.Vector3();
  private readonly cupPos = new THREE.Vector3();
  private readonly pawOut = new THREE.Vector3();
  private readonly gazeOut = new THREE.Vector3();
  private readonly restPaw = new THREE.Vector3();
  private attached = false;
  private pendingEnable = false;
  private enabled = false;

  private phase: Phase = 'wait';
  private phaseTime = 0;
  /** 何时允许下一次偷推（用引擎的 idleSec 计时，输入打断会重新排期）。 */
  private nextSneakAt = IDLE_TRIGGER_SEC;
  private lastInputTick = -1;
  /** 杯子累计被推离原位多少（随时间增长，到 EDGE_OFFSET 掉落）。 */
  private pushed = 0;
  private pushedAtSneakStart = 0;
  private cupY = 0;
  private cupTilt = 0;
  private opacity = 1;

  constructor() {
    const sideMat = new THREE.MeshBasicMaterial({ color: '#f4f7fb' });
    const rimMat = new THREE.MeshBasicMaterial({ color: '#d7e2f0' });
    const baseMat = new THREE.MeshBasicMaterial({ color: '#c2cede' });
    const bandMat = new THREE.MeshBasicMaterial({ color: '#4f9fe0' });
    const coffeeMat = new THREE.MeshBasicMaterial({ color: '#6b4a32' });
    this.cupMaterials.push(sideMat, rimMat, baseMat, bandMat, coffeeMat);

    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.118, 0.098, 0.30, 28, 1, true), sideMat);
    body.position.y = 0.15;
    const bottom = new THREE.Mesh(new THREE.CircleGeometry(0.098, 28), baseMat);
    bottom.rotation.x = Math.PI / 2;
    bottom.position.y = 0.002;
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.116, 0.011, 8, 28), rimMat);
    rim.rotation.x = Math.PI / 2;
    rim.position.y = 0.30;
    const coffee = new THREE.Mesh(new THREE.CircleGeometry(0.108, 28), coffeeMat);
    coffee.rotation.x = -Math.PI / 2;
    coffee.position.y = 0.285;
    const band = new THREE.Mesh(new THREE.CylinderGeometry(0.1195, 0.1135, 0.052, 28, 1, true), bandMat);
    band.position.y = 0.135;
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.072, 0.020, 10, 22, Math.PI * 1.45), rimMat);
    handle.position.set(0.135, 0.17, 0);
    handle.rotation.z = -Math.PI * 0.28;

    this.cup.add(body, bottom, rim, coffee, band, handle);
    this.group.add(this.cup);

    this.shadowMat = new THREE.MeshBasicMaterial({
      color: '#1d2b3a', transparent: true, opacity: 0.28, depthWrite: false,
    });
    this.shadow = new THREE.Mesh(new THREE.CircleGeometry(0.20, 24), this.shadowMat);
    this.shadow.rotation.x = -Math.PI / 2;
    this.shadow.position.y = 0.004;
    this.group.add(this.shadow);

    // 桌面：替换上游键盘鼠标。右缘正好在杯子推到 EDGE_OFFSET 时的位置外侧，
    // 让「推到桌沿掉下去」在画面上成立。整体以 home 为原点，attach 时再定位。
    const topMat = new THREE.MeshBasicMaterial({ color: '#c9a479' });
    const frontMat = new THREE.MeshBasicMaterial({ color: '#a67d54' });
    const edgeMat = new THREE.MeshBasicMaterial({ color: '#8d6747' });
    const grainMat = new THREE.MeshBasicMaterial({ color: '#b89068', transparent: true, opacity: 0.55 });
    this.tableMaterials.push(topMat, frontMat, edgeMat, grainMat);
    const top = new THREE.Mesh(new THREE.BoxGeometry(3.0, 0.08, 1.25), topMat);
    top.position.set(-0.10, -0.04, 1.02);
    const front = new THREE.Mesh(new THREE.BoxGeometry(3.0, 0.10, 0.055), frontMat);
    front.position.set(-0.10, -0.05, 1.65);
    const rightEdge = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.10, 1.25), edgeMat);
    rightEdge.position.set(1.40, -0.05, 1.02);
    this.table.add(top, front, rightEdge);
    // 几条细木纹，避免桌面看起来像一块纯色板。
    for (const z of [0.72, 1.02, 1.32]) {
      const grain = new THREE.Mesh(new THREE.PlaneGeometry(2.9, 0.018), grainMat);
      grain.rotation.x = -Math.PI / 2;
      grain.position.set(-0.10, 0.001, z);
      this.table.add(grain);
    }
    this.table.renderOrder = 25;
    this.table.visible = false;

    this.group.visible = false;
    this.group.renderOrder = 26;
  }

  /** 由场景管理器在切入本场景时调用。 */
  public setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) {
      this.group.visible = false;
      this.table.visible = false;
      this.phase = 'wait';
      this.phaseTime = 0;
    } else if (!this.attached) {
      this.pendingEnable = true;
    } else {
      this.group.visible = true;
      this.table.visible = true;
      this.phase = 'wait';
      this.phaseTime = 0;
      this.pushed = 0;
      this.pushedAtSneakStart = 0;
      this.cupY = 0;
      this.cupTilt = 0;
      this.opacity = 1;
      this.lastInputTick = -1;
      this.nextSneakAt = IDLE_TRIGGER_SEC;
      this.applyCupTransform();
    }
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public active(): boolean {
    return this.enabled && (this.phase === 'reach' || this.phase === 'sneak' || this.phase === 'tip' || this.phase === 'fall' || this.phase === 'freeze');
  }

  /** 本场景用桌面替换上游键盘鼠标。 */
  public hideDesk(): boolean {
    return this.enabled;
  }

  public step(ctx: SceneExtensionContext): void {
    if (!this.attached) {
      this.attached = true;
      this.home.copy(ctx.home);
      this.start.set(this.home.x + 1.02, 0, this.home.z + 0.90);
      this.cupPos.copy(this.start);
      this.restPaw.set(this.home.x + 0.28, 0.34, this.home.z + 0.62);
      this.table.position.set(this.home.x, this.home.y, this.home.z);
      ctx.scene.add(this.table);
      ctx.scene.add(this.group);
      this.applyCupTransform();
      if (this.pendingEnable) {
        this.pendingEnable = false;
        this.setEnabled(true);
      }
      return;
    }
    if (!this.enabled) return;

    // 主人是否刚输入过：inputTick 变化即视为「被发现」。
    const inputHappened = this.lastInputTick >= 0 && ctx.inputTick !== this.lastInputTick;
    this.lastInputTick = ctx.inputTick;
    if (inputHappened) {
      // 无论处在哪个阶段，主人回来都重新排期：先僵一会儿，再等一段空闲。
      this.nextSneakAt = ctx.idleSec + IDLE_TRIGGER_SEC;
      if (this.phase === 'reach' || this.phase === 'sneak' || this.phase === 'tip' || this.phase === 'fall') {
        // 立刻装无辜：缩回爪子，杯子停在原地（不复位，下次从这里继续推）。
        this.phase = 'freeze';
        this.phaseTime = 0;
      }
    }

    this.phaseTime += ctx.dt;

    switch (this.phase) {
      case 'wait':
        // idleSec 由引擎在每次真实键鼠输入时归零；到阈值才偷偷伸手。
        if (ctx.idleSec >= this.nextSneakAt) {
          this.pushedAtSneakStart = this.pushed;
          this.phase = 'reach';
          this.phaseTime = 0;
        }
        break;
      case 'reach': {
        // 爪子伸到杯壁接触点，杯子纹丝不动；到位后才允许进入 sneak 推杯。
        this.cupTilt = 0;
        if (this.phaseTime >= REACH_SEC) {
          this.phase = 'sneak';
          this.phaseTime = 0;
        }
        break;
      }
      case 'sneak': {
        const u = Math.min(1, this.phaseTime / SNEAK_PUSH_SEC);
        // 本次偷推相对「伸手时的位置」平滑推进，被打断也不会整段丢失。
        this.pushed = Math.min(EDGE_OFFSET, this.pushedAtSneakStart + PUSH_STEP * smooth(u));
        this.cupY = 0;
        this.cupTilt = -0.06 * smooth(u);
        this.opacity = 1;
        if (u >= 1) {
          if (this.pushed >= EDGE_OFFSET - 0.001) {
            this.phase = 'tip';
            this.phaseTime = 0;
          } else {
            // 推一下、停一下：间隔到且仍然空闲，再来一下。
            this.phase = 'wait';
            this.phaseTime = 0;
            this.nextSneakAt = ctx.idleSec + SNEAK_INTERVAL_SEC;
          }
        }
        break;
      }
      case 'freeze':
        // 僵住装无辜；保持 nextSneakAt（输入时已按 IDLE_TRIGGER_SEC 重排）。
        this.cupTilt *= 0.90;
        if (this.phaseTime >= FREEZE_SEC) {
          this.phase = 'wait';
          this.phaseTime = 0;
          this.nextSneakAt = Math.max(this.nextSneakAt, ctx.idleSec + SNEAK_INTERVAL_SEC);
        }
        break;
      case 'tip': {
        const u = Math.min(1, this.phaseTime / 0.6);
        this.pushed = EDGE_OFFSET + 0.10 * smooth(u);
        this.cupY = -0.10 * smooth(u);
        this.cupTilt = -0.06 - 1.05 * smooth(u);
        if (u >= 1) {
          this.phase = 'fall';
          this.phaseTime = 0;
        }
        break;
      }
      case 'fall': {
        const u = Math.min(1, this.phaseTime / 1.05);
        this.pushed = EDGE_OFFSET + 0.10 + 0.25 * smooth(u);
        this.cupY = -0.10 - 1.65 * (u * u);
        this.cupTilt = -1.11 - 1.6 * u;
        this.opacity = 1 - smooth(Math.max(0, (u - 0.25) / 0.55));
        if (u >= 1) {
          this.phase = 'reset';
          this.phaseTime = 0;
        }
        break;
      }
      case 'reset':
        this.opacity = 0;
        if (this.phaseTime >= 0.9) {
          // 换一杯新的，从头开始偷推。
          this.pushed = 0;
          this.cupY = 0;
          this.cupTilt = 0;
          this.opacity = 1;
          this.phase = 'wait';
          this.phaseTime = 0;
          this.nextSneakAt = ctx.idleSec + IDLE_TRIGGER_SEC;
        }
        break;
    }
    this.applyCupTransform();
  }

  private applyCupTransform(): void {
    this.cupPos.set(this.start.x + this.pushed, this.start.y + this.cupY, this.start.z);
    this.cup.position.copy(this.cupPos);
    this.cup.rotation.set(0, -0.18, this.cupTilt);
    for (const mat of this.cupMaterials) {
      mat.transparent = this.opacity < 1;
      mat.opacity = this.opacity;
    }
    this.shadowMat.opacity = 0.28 * this.opacity * (1 - Math.max(0, this.pushed) * 0.9);
  }

  /**
   * 右爪：空闲偷推时伸向杯子并随杯子移动；被发现立刻缩回原位（假装没碰过）。
   */
  public pawTarget(side: 'L' | 'R'): THREE.Vector3 | null {
    if (side !== 'R' || !this.enabled) return null;
    if (this.phase !== 'reach' && this.phase !== 'sneak' && this.phase !== 'tip') return null;
    // reach 阶段只插值伸爪、杯子不动；sneak/tip 阶段爪子已贴住杯壁，必须跟着杯子走。
    const reach = this.phase === 'reach' ? smooth(this.phaseTime / REACH_SEC) : 1;
    const contactX = this.cupPos.x - 0.145;
    const contactY = this.cupPos.y + 0.19;
    const contactZ = this.cupPos.z + 0.02;
    this.pawOut.set(
      THREE.MathUtils.lerp(this.restPaw.x, contactX, reach),
      THREE.MathUtils.lerp(this.restPaw.y, contactY, reach),
      THREE.MathUtils.lerp(this.restPaw.z, contactZ, reach),
    );
    return this.pawOut;
  }

  /**
   * 视线：偷推时偷瞄杯子；被发现后返回 null，交还给引擎默认的「看鼠标」，
   * 于是猫立刻抬头装作什么都没发生。
   */
  public gazeTarget(): THREE.Vector3 | null {
    if (!this.enabled) return null;
    if (this.phase !== 'reach' && this.phase !== 'sneak' && this.phase !== 'tip') return null;
    return this.gazeOut.copy(this.cupPos).setY(this.cupPos.y + 0.2);
  }

  public dispose(): void {
    this.group.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      mesh.geometry?.dispose();
    });
    for (const mat of this.cupMaterials) mat.dispose();
    for (const mat of this.tableMaterials) mat.dispose();
    this.shadowMat.dispose();
    this.table.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      mesh.geometry?.dispose();
    });
    this.table.clear();
    this.group.clear();
  }
}
