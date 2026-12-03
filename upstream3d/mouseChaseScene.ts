/**
 * OTools 插件新增场景：小猫趁主人不在，在桌上捉老鼠。
 *
 * 小剧情（每次随机结局）：
 *  老鼠从桌角洞里探头 → 沿桌面小跑 → 猫压低身子盯上（双爪慢慢逼近）→
 *  猫猛地扑过去 → 要么按住老鼠（它翻肚皮蹬腿），要么扑空、老鼠嗖地溜走。
 *  真实键鼠输入 → 猫立刻缩爪装无辜，老鼠也定住不动；再空闲继续。
 *
 * 实现 SceneExtension：借用引擎真实猫爪 / 视线 / 帧循环；老鼠是程序化
 * Three.js 几何（身体 + 头 + 耳朵 + 眼睛 + 鼻子 + 会摆的尾巴），地面用 FloorProp
 * （木地板 + 地毯）——捉老鼠发生在地板上，和桌面场景不同。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';
import { FloorProp } from './floorProp';

/** 空闲多久开始捉老鼠（秒）。 */
const IDLE_TRIGGER_SEC = 5.5;
/** 两场之间的间隔（秒）。 */
const CHASE_INTERVAL_SEC = 2.6;
const PEEK_SEC = 0.55;
const SCURRY_SEC = 1.15;
const STALK_SEC = 0.85;
const POUNCE_SEC = 0.30;
const CAUGHT_SEC = 1.25;
const MISS_SEC = 0.55;
const ESCAPE_SEC = 0.55;
const FREEZE_SEC = 1.1;
const MOUSE_R = 0.135;
/** 老鼠跑动轨道的 Z（相对 home），在桌面偏后一点。 */
const TRACK_Z = 1.18;
/** 洞口（左）与逃跑终点（右）的 X（相对 home）。 */
const HOLE_X = -1.38;
const EXIT_X = 1.30;
/** 猫扑击的停留点（老鼠小跑的终点）。 */
const STALK_X = 0.26;

type Phase = 'wait' | 'peek' | 'scurry' | 'stalk' | 'pounce' | 'caught' | 'miss' | 'escape' | 'freeze';

function smooth(u: number): number {
  const x = Math.max(0, Math.min(1, u));
  return x * x * (3 - 2 * x);
}

export class MouseChaseScene implements SceneExtension {
  private readonly floor = new FloorProp();
  private readonly group = new THREE.Group();
  private readonly mouse = new THREE.Group();
  private readonly tail: THREE.Mesh;
  private readonly shadow: THREE.Mesh;
  private readonly shadowMat: THREE.MeshBasicMaterial;
  private readonly mouseMaterials: THREE.Material[] = [];
  private readonly home = new THREE.Vector3();
  private readonly mousePos = new THREE.Vector3();
  private readonly gazeOut = new THREE.Vector3();
  private readonly pawL = new THREE.Vector3();
  private readonly pawR = new THREE.Vector3();
  private readonly restPawL = new THREE.Vector3();
  private readonly restPawR = new THREE.Vector3();
  private attached = false;
  private pendingEnable = false;
  private enabled = false;

  private phase: Phase = 'wait';
  private phaseTime = 0;
  private nextChaseAt = IDLE_TRIGGER_SEC;
  private lastInputTick = -1;
  /** 本场是否扑中（开场随机决定，约 55% 命中）。 */
  private willCatch = true;
  private mouseX = HOLE_X;
  private mouseY = 0;
  private mouseRoll = 0;
  private tailPhase = 0;
  private opacity = 1;

  constructor() {
    const furMat = new THREE.MeshBasicMaterial({ color: '#8b8f99' });
    const bellyMat = new THREE.MeshBasicMaterial({ color: '#c6cad2' });
    const earMat = new THREE.MeshBasicMaterial({ color: '#e79ab0' });
    const eyeMat = new THREE.MeshBasicMaterial({ color: '#15161c' });
    const noseMat = new THREE.MeshBasicMaterial({ color: '#e0798f' });
    const tailMat = new THREE.MeshBasicMaterial({ color: '#d79aa8' });
    this.mouseMaterials.push(furMat, bellyMat, earMat, eyeMat, noseMat, tailMat);

    // 身体（略微拉长的球）
    const body = new THREE.Mesh(new THREE.SphereGeometry(MOUSE_R, 24, 18), furMat);
    body.scale.set(1.28, 0.86, 0.94);
    this.mouse.add(body);
    const belly = new THREE.Mesh(new THREE.SphereGeometry(MOUSE_R * 0.74, 20, 14), bellyMat);
    belly.scale.set(1.1, 0.55, 0.8);
    belly.position.set(0.02, -0.07, 0.02);
    this.mouse.add(belly);

    // 头（在 +X 侧，朝右跑）
    const head = new THREE.Mesh(new THREE.SphereGeometry(MOUSE_R * 0.72, 20, 16), furMat);
    head.position.set(MOUSE_R * 1.05, MOUSE_R * 0.18, 0);
    this.mouse.add(head);
    // 耳朵
    for (const z of [-0.075, 0.075]) {
      const ear = new THREE.Mesh(new THREE.CircleGeometry(MOUSE_R * 0.42, 18), earMat);
      ear.position.set(MOUSE_R * 0.95, MOUSE_R * 0.72, z);
      ear.rotation.y = Math.PI / 2;
      this.mouse.add(ear);
    }
    // 眼睛
    for (const z of [-0.062, 0.062]) {
      const eye = new THREE.Mesh(new THREE.SphereGeometry(MOUSE_R * 0.13, 12, 10), eyeMat);
      eye.position.set(MOUSE_R * 1.62, MOUSE_R * 0.28, z);
      this.mouse.add(eye);
    }
    // 鼻尖
    const nose = new THREE.Mesh(new THREE.SphereGeometry(MOUSE_R * 0.12, 12, 10), noseMat);
    nose.position.set(MOUSE_R * 1.74, MOUSE_R * 0.10, 0);
    this.mouse.add(nose);

    // 尾巴（会在 step 里摆动）
    const tailCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-MOUSE_R * 1.2, 0, 0),
      new THREE.Vector3(-MOUSE_R * 1.9, 0.02, 0.06),
      new THREE.Vector3(-MOUSE_R * 2.5, 0.05, -0.05),
      new THREE.Vector3(-MOUSE_R * 3.0, 0.02, 0.08),
    ]);
    this.tail = new THREE.Mesh(new THREE.TubeGeometry(tailCurve, 16, 0.011, 6, false), tailMat);
    this.mouse.add(this.tail);

    this.group.add(this.mouse);

    this.shadowMat = new THREE.MeshBasicMaterial({
      color: '#1d2b3a', transparent: true, opacity: 0.26, depthWrite: false,
    });
    this.shadow = new THREE.Mesh(new THREE.CircleGeometry(MOUSE_R * 1.6, 20), this.shadowMat);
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
      this.floor.setVisible(false);
      this.phase = 'wait';
      this.phaseTime = 0;
    } else if (!this.attached) {
      this.pendingEnable = true;
    } else {
      this.group.visible = true;
      this.floor.setVisible(true);
      this.phase = 'wait';
      this.phaseTime = 0;
      this.mouseX = HOLE_X;
      this.mouseY = 0;
      this.mouseRoll = 0;
      this.opacity = 1;
      this.lastInputTick = -1;
      this.nextChaseAt = IDLE_TRIGGER_SEC;
      this.applyMouseTransform();
    }
  }

  public isEnabled(): boolean { return this.enabled; }

  public active(): boolean {
    return this.enabled && this.phase !== 'wait';
  }

  public hideDesk(): boolean { return this.enabled; }

  public step(ctx: SceneExtensionContext): void {
    if (!this.attached) {
      this.attached = true;
      this.home.copy(ctx.home);
      this.restPawR.set(this.home.x + 0.28, 0.34, this.home.z + 0.62);
      this.restPawL.set(this.home.x - 0.28, 0.34, this.home.z + 0.62);
      this.floor.placeAt(this.home);
      ctx.scene.add(this.floor.group);
      ctx.scene.add(this.group);
      this.applyMouseTransform();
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
      this.nextChaseAt = ctx.idleSec + IDLE_TRIGGER_SEC;
      if (this.phase !== 'wait') {
        this.phase = 'freeze';
        this.phaseTime = 0;
      }
    }

    this.phaseTime += ctx.dt;
    this.tailPhase += ctx.dt * 12;

    switch (this.phase) {
      case 'wait':
        if (ctx.idleSec >= this.nextChaseAt) {
          this.willCatch = Math.random() < 0.55;
          this.mouseX = HOLE_X;
          this.mouseY = -MOUSE_R * 1.2; // 藏在桌沿下
          this.mouseRoll = 0;
          this.opacity = 1;
          this.phase = 'peek';
          this.phaseTime = 0;
        }
        break;
      case 'peek': {
        const u = Math.min(1, this.phaseTime / PEEK_SEC);
        this.mouseX = HOLE_X + 0.16 * smooth(u);
        this.mouseY = -MOUSE_R * 1.2 * (1 - smooth(u));
        if (u >= 1) { this.phase = 'scurry'; this.phaseTime = 0; }
        break;
      }
      case 'scurry': {
        const u = Math.min(1, this.phaseTime / SCURRY_SEC);
        this.mouseX = THREE.MathUtils.lerp(HOLE_X + 0.16, STALK_X, smooth(u));
        // 小跑时身体上下颠簸
        this.mouseY = Math.abs(Math.sin(u * Math.PI * 7)) * 0.035;
        this.mouseRoll = Math.sin(u * Math.PI * 7) * 0.06;
        if (u >= 1) { this.phase = 'stalk'; this.phaseTime = 0; }
        break;
      }
      case 'stalk': {
        // 老鼠停住警觉地嗅，猫压低双爪慢慢逼近。
        this.mouseX = STALK_X + Math.sin(this.phaseTime * 9) * 0.015;
        this.mouseY = 0;
        this.mouseRoll = 0;
        if (this.phaseTime >= STALK_SEC) { this.phase = 'pounce'; this.phaseTime = 0; }
        break;
      }
      case 'pounce': {
        const u = Math.min(1, this.phaseTime / POUNCE_SEC);
        if (this.willCatch) {
          // 按住老鼠：老鼠僵住
          this.mouseX = STALK_X;
        } else {
          // 扑空：老鼠提前窜出去一点
          this.mouseX = STALK_X + 0.34 * smooth(u);
        }
        this.mouseY = 0;
        if (u >= 1) {
          this.phase = this.willCatch ? 'caught' : 'miss';
          this.phaseTime = 0;
        }
        break;
      }
      case 'caught': {
        // 被按住：老鼠翻肚皮蹬腿
        const u = Math.min(1, this.phaseTime / CAUGHT_SEC);
        this.mouseX = STALK_X + Math.sin(this.phaseTime * 22) * 0.02;
        this.mouseRoll = Math.PI * 0.75 * smooth(Math.min(1, u * 2)) + Math.sin(this.phaseTime * 18) * 0.12;
        this.mouseY = 0.02;
        if (u >= 1) {
          this.phase = 'escape';
          this.phaseTime = 0;
          this.mouseRoll = 0;
        }
        break;
      }
      case 'miss': {
        const u = Math.min(1, this.phaseTime / MISS_SEC);
        this.mouseX = THREE.MathUtils.lerp(STALK_X + 0.34, EXIT_X * 0.82, smooth(u));
        this.mouseY = Math.abs(Math.sin(u * Math.PI * 11)) * 0.05;
        if (u >= 1) { this.phase = 'escape'; this.phaseTime = 0; }
        break;
      }
      case 'escape': {
        const u = Math.min(1, this.phaseTime / ESCAPE_SEC);
        this.mouseX = THREE.MathUtils.lerp(this.mouseX, EXIT_X, smooth(u));
        this.mouseY = -MOUSE_R * 1.2 * smooth(u); // 钻下桌沿
        this.opacity = 1 - smooth(Math.max(0, (u - 0.6) / 0.4));
        if (u >= 1) {
          this.mouseX = HOLE_X;
          this.mouseY = -MOUSE_R * 1.2;
          this.mouseRoll = 0;
          this.opacity = 1;
          this.phase = 'wait';
          this.phaseTime = 0;
          this.nextChaseAt = ctx.idleSec + CHASE_INTERVAL_SEC;
        }
        break;
      }
      case 'freeze':
        if (this.phaseTime >= FREEZE_SEC) {
          this.phase = 'wait';
          this.phaseTime = 0;
          this.mouseX = HOLE_X;
          this.mouseY = -MOUSE_R * 1.2;
          this.mouseRoll = 0;
          this.nextChaseAt = ctx.idleSec + IDLE_TRIGGER_SEC;
        }
        break;
    }
    this.applyMouseTransform();
  }

  private applyMouseTransform(): void {
    this.mousePos.set(this.home.x + this.mouseX, this.mouseY + MOUSE_R, this.home.z + TRACK_Z);
    this.mouse.position.copy(this.mousePos);
    this.mouse.rotation.set(0, 0, this.mouseRoll);
    // 尾巴摆动
    this.tail.rotation.y = Math.sin(this.tailPhase) * 0.35;
    for (const mat of this.mouseMaterials) {
      mat.transparent = this.opacity < 1;
      mat.opacity = this.opacity;
    }
    this.shadow.position.set(this.mousePos.x, 0.004, this.mousePos.z);
    this.shadowMat.opacity = 0.26 * this.opacity;
  }

  /** 蓄力与扑击时双爪伸向老鼠；平时返回 null 交给引擎默认。 */
  public pawTarget(side: 'L' | 'R'): THREE.Vector3 | null {
    if (!this.enabled) return null;
    let weight = 0;
    if (this.phase === 'stalk') weight = smooth(this.phaseTime / STALK_SEC) * 0.55;
    else if (this.phase === 'pounce') weight = 0.55 + 0.45 * smooth(this.phaseTime / POUNCE_SEC);
    else if (this.phase === 'caught') weight = 1;
    else if (this.phase === 'miss') weight = 1 - smooth(this.phaseTime / MISS_SEC);
    if (weight <= 0) return null;

    const target = side === 'R' ? this.pawR : this.pawL;
    const rest = side === 'R' ? this.restPawR : this.restPawL;
    const spread = side === 'R' ? 0.09 : -0.09;
    target.set(
      THREE.MathUtils.lerp(rest.x, this.mousePos.x + spread, weight),
      THREE.MathUtils.lerp(rest.y, this.mousePos.y + MOUSE_R * 0.5, weight),
      THREE.MathUtils.lerp(rest.z, this.mousePos.z - 0.04, weight),
    );
    return target;
  }

  /** 全程盯着老鼠；被发现后交还给默认看鼠标。 */
  public gazeTarget(): THREE.Vector3 | null {
    if (!this.enabled || this.phase === 'wait' || this.phase === 'freeze') return null;
    return this.gazeOut.copy(this.mousePos);
  }

  public dispose(): void {
    this.group.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      mesh.geometry?.dispose();
    });
    for (const mat of this.mouseMaterials) mat.dispose();
    this.shadowMat.dispose();
    this.floor.dispose();
    this.group.clear();
  }
}
