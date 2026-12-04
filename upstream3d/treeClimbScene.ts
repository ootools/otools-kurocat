/**
 * OTools 插件新增场景：小猫爬树。
 *
 * 上游引擎有桌面/地板场景，但没有树。这里补一棵程序化的树（树干 + 树杈 + 叶簇 +
 * 地面草丛），让猫从地面走到树边、一节一节往上扒、蹲在树杈上歇一会儿再溜下来。
 * 爬升用 SceneExtensionContext.home.y 抬升整只猫（引擎随后算 catRoot.position），
 * 左右爪用 pawTarget 交替扒住树干，视线用 gazeTarget 盯上方树杈；不改上游渲染代码。
 *
 * 高度范围刻意压在 y≈0.78 以内：相机锚点 y=0.82、fov 22°，再高猫头就出画了。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';

/** 空闲多久开始爬（秒）。 */
const IDLE_TRIGGER_SEC = 5;
/** 各阶段时长（秒）。 */
const APPROACH_SEC = 1.0;
const CLIMB_SEC = 4.2;
const PERCH_MIN_SEC = 6;
const PERCH_VAR_SEC = 4;
const DESCEND_SEC = 2.2;
const FREEZE_SEC = 1.2;
/** 爬到的最高 home.y（世界单位），再高猫头出画。 */
const CLIMB_TOP = 0.78;
/** 树干相对猫出生点的偏移：放在猫左前方，让树干在宽大的猫身前露出、形成抱树爬的视觉。 */
const TREE_DX = -0.62;
const TREE_DZ = 0.86;
/** 猫贴着树干时 home.x 的偏移（树干右侧）。猫身很宽，要让树露在左侧。 */
const HUG_OFFSET = 0.56;
/** 爬升分几节，每节一次「扒一下歇一下」的停顿。 */
const CLIMB_STEPS = 3;

type Phase = 'wait' | 'approach' | 'climb' | 'perch' | 'descend' | 'freeze';

function smooth(u: number): number {
  const x = Math.max(0, Math.min(1, u));
  return x * x * (3 - 2 * x);
}

function mat(color: string): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({ color });
}

/** 程序化一棵树：树干（带节环）+ 两根树杈 + 几团叶簇 + 地面土堆草丛。 */
function makeTree(): THREE.Group {
  const tree = new THREE.Group();

  // 树干：上细下粗的圆柱，加几道深色节环做出树皮层次。
  const bark = mat('#8a623c');
  const trunkH = 2.30;
  const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.22, trunkH, 12), bark);
  trunk.position.y = trunkH / 2;
  tree.add(trunk);
  const ringMat = mat('#6f4d2e');
  for (let i = 0; i < 7; i++) {
    const y = 0.26 + i * 0.29;
    const r = 0.21 - i * 0.009;
    const ring = new THREE.Mesh(new THREE.TorusGeometry(r, 0.014, 6, 14), ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = y;
    tree.add(ring);
  }

  // 猫蹲的那根杈：横着伸到猫身下面，高度约等于猫根 y=0.78 + 脚底余量。
  const branchMat = mat('#7d5734');
  const perch = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.095, 0.74, 8), branchMat);
  perch.position.set(0.30, 0.86, 0.04);
  perch.rotation.z = -Math.PI / 2;
  tree.add(perch);

  // 上方两根树杈：一左一右斜向上，末端各有叶簇。
  const rightBranch = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.08, 0.78, 8), branchMat);
  rightBranch.position.set(0.30, 1.72, 0.02);
  rightBranch.rotation.z = -Math.PI / 4.2;
  tree.add(rightBranch);
  const leftBranch = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.075, 0.72, 8), branchMat);
  leftBranch.position.set(-0.30, 1.88, -0.04);
  leftBranch.rotation.z = Math.PI / 3.6;
  tree.add(leftBranch);

  // 叶簇：几团低多边形球堆在树杈末端和树顶，深浅绿错开。
  const leafMats = [mat('#3f9d5c'), mat('#4fb06b'), mat('#348a50')];
  // 叶簇偏树干左上方，右侧（猫头一侧）留空，避免挡住猫脸。
  const leafSpots: Array<[number, number, number, number]> = [
    [-0.34, 2.02, 0.02, 0.26], [-0.56, 2.20, -0.06, 0.22],
    [-0.62, 2.16, -0.04, 0.25], [-0.42, 2.38, 0.04, 0.20],
    [-0.10, 2.46, 0.0, 0.28], [0.12, 2.36, -0.06, 0.20],
  ];
  leafSpots.forEach(([x, y, z, r], i) => {
    const leaf = new THREE.Mesh(
      new THREE.IcosahedronGeometry(r, 0),
      leafMats[i % leafMats.length],
    );
    leaf.position.set(x, y, z);
    leaf.rotation.set(i * 0.7, i * 1.1, i * 0.4);
    tree.add(leaf);
  });

  // 地面土堆 + 几丛草，让树像是长在地上而不是浮空。
  const mound = new THREE.Mesh(new THREE.SphereGeometry(0.42, 16, 8), mat('#9a7a52'));
  mound.scale.set(1.1, 0.14, 0.9);
  mound.position.y = 0.02;
  tree.add(mound);
  const grassMats = [mat('#4fa268'), mat('#68b57b')];
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2 + 0.4;
    const gx = Math.cos(a) * 0.34;
    const gz = Math.sin(a) * 0.30;
    const blade = new THREE.Mesh(new THREE.ConeGeometry(0.05, 0.20, 5), grassMats[i % 2]);
    blade.position.set(gx, 0.10, gz);
    blade.rotation.z = Math.cos(a) * 0.25;
    tree.add(blade);
  }
  return tree;
}

export class TreeClimbScene implements SceneExtension {
  private readonly group = new THREE.Group();
  private readonly tree = makeTree();
  private readonly home = new THREE.Vector3();
  private readonly origin = new THREE.Vector3();
  private readonly treePos = new THREE.Vector3();
  /** 引擎的 homePos 引用：场景必须改它才能真正驱动猫的位置。 */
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
  /** 树杈上蹲多久。 */
  private perchFor = PERCH_MIN_SEC;
  /** 爬升时当前是第几节（决定哪只爪先扒）。 */
  private climbStep = 0;
  private pauseUntil = 0;

  constructor() {
    this.group.add(this.tree);
    this.group.visible = false;
    this.group.renderOrder = 26;
  }

  public setEnabled(on: boolean): void {
    const was = this.enabled;
    this.enabled = Boolean(on);
    if (!this.enabled) {
      this.group.visible = false;
      this.resetRound();
      this.home.y = 0;
      // 切走场景时把引擎 homePos 归位，否则猫会悬在半空。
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
    this.climbStep = 0;
    this.pauseUntil = 0;
    this.home.copy(this.origin);
  }

  private goClimb(): void {
    this.phase = 'climb';
    this.phaseTime = 0;
    this.climbStep = 0;
    this.pauseUntil = 0;
  }

  public step(ctx: SceneExtensionContext): void {
    if (!this.attached) {
      this.attached = true;
      this.homeRef = ctx.home;
      this.home.copy(ctx.home);
      this.origin.copy(ctx.home);
      this.treePos.set(this.origin.x + TREE_DX, 0, this.origin.z + TREE_DZ);
      this.tree.position.copy(this.treePos);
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
      // 主人回来了：从树上出溜下来，装作没事。
      this.phase = 'freeze';
      this.phaseTime = 0;
      this.nextAt = ctx.idleSec + IDLE_TRIGGER_SEC;
    }

    this.phaseTime += ctx.dt;
    const hugX = this.treePos.x + HUG_OFFSET;

    switch (this.phase) {
      case 'wait':
        if (ctx.idleSec >= this.nextAt) {
          this.phase = 'approach';
          this.phaseTime = 0;
        }
        break;

      case 'approach': {
        const u = smooth(this.phaseTime / APPROACH_SEC);
        this.home.x = THREE.MathUtils.lerp(this.origin.x, hugX, u);
        this.home.z = THREE.MathUtils.lerp(this.origin.z, this.treePos.z - 0.08, u);
        this.home.y = 0;
        if (u >= 1) this.goClimb();
        break;
      }

      case 'climb': {
        // 一节一节往上扒：每节前段抬升、后段停一下，像换爪抓稳。
        const raw = Math.min(1, this.phaseTime / CLIMB_SEC);
        const scaled = raw * CLIMB_STEPS;
        this.climbStep = Math.min(CLIMB_STEPS - 1, Math.floor(scaled));
        const within = scaled - Math.floor(scaled);
        const base = this.climbStep / CLIMB_STEPS;
        const rise = within < 0.72 ? smooth(within / 0.72) / CLIMB_STEPS : 1 / CLIMB_STEPS;
        this.home.y = (base + Math.min(rise, 1 / CLIMB_STEPS)) * CLIMB_TOP;
        // 贴紧树干，随高度略微上抬一点点身体倾斜感（用 z 小幅前后挪动）。
        this.home.x = hugX + Math.sin(raw * Math.PI * 2) * 0.012;
        this.home.z = this.treePos.z - 0.08 + Math.sin(raw * Math.PI * 4) * 0.015;
        if (raw >= 1) {
          this.phase = 'perch';
          this.phaseTime = 0;
          this.perchFor = PERCH_MIN_SEC + Math.random() * PERCH_VAR_SEC;
        }
        break;
      }

      case 'perch': {
        // 蹲在树杈上：缓慢呼吸起伏，偶尔换一下重心。
        const breath = Math.sin(ctx.elapsed * 1.6) * 0.010;
        const shift = Math.sin(ctx.elapsed * 0.7) * 0.02;
        this.home.x = hugX + shift;
        this.home.y = CLIMB_TOP + breath;
        if (this.phaseTime >= this.perchFor) {
          this.phase = 'descend';
          this.phaseTime = 0;
        }
        break;
      }

      case 'descend': {
        const u = smooth(this.phaseTime / DESCEND_SEC);
        this.home.y = CLIMB_TOP * (1 - u);
        this.home.x = THREE.MathUtils.lerp(hugX, this.origin.x, u);
        this.home.z = THREE.MathUtils.lerp(this.treePos.z - 0.08, this.origin.z, u);
        if (u >= 1) {
          this.phase = 'wait';
          this.phaseTime = 0;
          this.nextAt = ctx.idleSec + IDLE_TRIGGER_SEC;
        }
        break;
      }

      case 'freeze': {
        // 受惊出溜下来：比正常下树快，落地后重新等空闲。
        const u = smooth(this.phaseTime / FREEZE_SEC);
        this.home.y = THREE.MathUtils.lerp(this.home.y, 0, Math.min(1, ctx.dt * 6 + u * 0.3));
        this.home.x = THREE.MathUtils.lerp(this.home.x, this.origin.x, Math.min(1, ctx.dt * 4));
        if (this.phaseTime >= FREEZE_SEC) {
          this.home.y = 0;
          this.phase = 'wait';
          this.phaseTime = 0;
        }
        break;
      }
    }
    // 关键：把算出的位置写回引擎的 homePos，猫才会真的跟着升高/移动。
    // 引擎每帧读 ctx.home 来算 catRoot.position；只改内部副本不会生效。
    ctx.home.copy(this.home);
  }

  /** 爬升/下树时左右爪交替扒树干；蹲树杈时前爪搭在枝上。 */
  public pawTarget(side: 'L' | 'R'): THREE.Vector3 | null {
    if (!this.enabled) return null;
    if (this.phase === 'climb' || this.phase === 'descend') {
      const lead = this.climbStep % 2 === 0 ? 'R' : 'L';
      const reach = side === lead ? 0.10 : 0.02;
      this.pawOut.set(
        this.treePos.x + 0.20 + reach,
        Math.max(0.2, this.home.y + 0.24),
        this.treePos.z + 0.10,
      );
      return this.pawOut;
    }
    if (this.phase === 'perch') {
      this.pawOut.set(
        this.treePos.x + 0.36,
        this.home.y + 0.10,
        this.treePos.z + 0.18,
      );
      return this.pawOut;
    }
    return null;
  }

  /** 爬的时候盯着上方树杈，蹲稳后看看周围。 */
  public gazeTarget(): THREE.Vector3 | null {
    if (!this.enabled || this.phase === 'wait' || this.phase === 'freeze') return null;
    if (this.phase === 'perch') {
      this.gazeOut.set(this.treePos.x + 0.55, this.home.y + 0.30, this.treePos.z + 0.10);
    } else {
      this.gazeOut.set(this.treePos.x, this.home.y + 0.55, this.treePos.z + 0.08);
    }
    return this.gazeOut;
  }
}
