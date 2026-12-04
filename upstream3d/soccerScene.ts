/**
 * OTools 插件新增场景：多猫一起踢球。
 *
 * 每只猫是独立透明窗口，各自跑一份引擎。这里用同源 BroadcastChannel 共享一颗球：
 * 在线窗口里 id 最小的当「房主」模拟球物理（屏幕归一化坐标，30Hz 广播），其它窗口
 * 只接收并渲染。每个窗口把参与猫的屏幕位置映射到本窗口的球场，于是一只窗口里能
 * 看到球和其它猫的代理，球靠近本猫时伸爪踢出去——多猫窗口同时开启时就是一起踢球。
 *
 * 浏览器不支持 BroadcastChannel 或只有一只猫时自动退化为单人颠球，行为仍然完整。
 * 球场 / 足球 / 代理猫全部程序化几何，不改上游渲染代码。
 */
import * as THREE from 'three';
import type { SceneExtension, SceneExtensionContext } from './catEngine3d';

const CHANNEL = 'kurocat-soccer-v1';
const IDLE_TRIGGER_SEC = 6;
const COLORS = ['#33353d', '#f1e7da', '#e29a5c', '#ded3c2', '#454854', '#c9a16c', '#f0c24b'];
/** 幽灵猫用亮色：主猫通常是深色，深色幽灵会糊成一团。 */
const GHOST_COLORS = ['#f1e7da', '#e29a5c', '#c9a16c', '#f0c24b', '#ded3c2'];

interface Peer {
  id: string;
  x: number;
  y: number;
  color: string;
  last: number;
}

type SoccerMsg =
  | { t: 'hello'; id: string; x: number; y: number; color: string }
  | { t: 'beat'; id: string; x: number; y: number; color: string }
  | { t: 'bye'; id: string }
  | { t: 'ball'; x: number; y: number; vx: number; vy: number }
  | { t: 'kick'; id: string; power: number };

interface ScreenRect {
  x: number;
  y: number;
  w: number;
  h: number;
  screenW: number;
  screenH: number;
}

/** 从窗口/屏幕像素算出猫在整块屏幕上的归一化位置（0..1）。 */
function normalizeScreen(rect: ScreenRect): { x: number; y: number } {
  return {
    x: (rect.x + rect.w / 2) / Math.max(1, rect.screenW),
    y: (rect.y + rect.h / 2) / Math.max(1, rect.screenH),
  };
}

function colorFor(id: string): string {
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  return COLORS[Math.abs(hash) % COLORS.length];
}

/** 一只代理猫：椭圆身体 + 耳朵 + 眼睛 + 尾巴，不用第二份引擎。 */
function makeProxyCat(color: string): THREE.Group {
  const group = new THREE.Group();
  const bodyMat = new THREE.MeshBasicMaterial({ color });
  const eyeMat = new THREE.MeshBasicMaterial({ color: '#d8f248' });
  const body = new THREE.Mesh(new THREE.SphereGeometry(0.20, 14, 10), bodyMat);
  body.scale.set(0.9, 1.0, 0.75);
  body.position.y = 0.22;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.16, 14, 10), bodyMat);
  head.position.y = 0.48;
  for (const side of [-1, 1]) {
    const ear = new THREE.Mesh(new THREE.ConeGeometry(0.07, 0.13, 8), bodyMat);
    ear.position.set(side * 0.10, 0.62, 0);
    group.add(ear);
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.032, 8, 8), eyeMat);
    eye.position.set(side * 0.065, 0.50, 0.14);
    group.add(eye);
  }
  const tail = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.035, 0.34, 8), bodyMat);
  tail.position.set(0.17, 0.30, -0.12);
  tail.rotation.z = -0.7;
  group.add(body, head, tail);
  return group;
}

export class SoccerScene implements SceneExtension {
  private readonly id = `kuro-${Math.random().toString(36).slice(2, 10)}`;
  private readonly color = colorFor(this.id);
  private channel: BroadcastChannel | null = null;
  private readonly peers = new Map<string, Peer>();
  private readonly ball = { x: 0.5, y: 0.5, vx: 0, vy: 0 };
  private readonly group = new THREE.Group();
  private readonly ballMesh = new THREE.Group();
  private readonly proxies = new Map<string, THREE.Group>();
  /** 本地幽灵猫：成员猫窗口被收起后，由主窗口替它们渲染。 */
  private readonly ghosts = new Map<string, { proxy: THREE.Group; phase: number }>();
  private readonly home = new THREE.Vector3();
  private readonly ballLocal = new THREE.Vector3();
  private readonly pawOut = new THREE.Vector3();
  private readonly gazeOut = new THREE.Vector3();
  private readonly myScreen = { x: 0.5, y: 0.5 };
  private readonly bounds = { minX: 0.3, maxX: 0.7, minY: 0.3, maxY: 0.7 };
  private attached = false;
  private pendingEnable = false;
  private enabled = false;
  private isHost = true;
  private phase: 'wait' | 'play' | 'freeze' = 'wait';
  private phaseTime = 0;
  private nextAt = IDLE_TRIGGER_SEC;
  private lastInputTick = -1;
  private broadcastIn = 0;
  private heartbeatIn = 0.5;
  private screenRefreshIn = 0;
  private kickCooldown = 0;
  private kickAnim = 0;
  private goalFlash = 0;

  constructor() {
    const grass = new THREE.Mesh(
      new THREE.PlaneGeometry(4.6, 3.2),
      new THREE.MeshBasicMaterial({ color: '#4f9f63', side: THREE.DoubleSide }),
    );
    grass.rotation.x = -Math.PI / 2;
    this.group.add(grass);

    // 白线：边线、中线、中圈；球门用两根白柱加横梁。
    const lineMat = new THREE.MeshBasicMaterial({ color: '#eef7f2' });
    const lines: Array<[number, number, number, number]> = [
      [0, 0, 4.6, 0.025], [0, 3.2, 4.6, 0.025],
      [-2.3, 1.6, 0.025, 3.2], [2.3, 1.6, 0.025, 3.2],
      [0, 1.6, 0.02, 3.2],
    ];
    for (const [x, z, w, d] of lines) {
      const line = new THREE.Mesh(new THREE.PlaneGeometry(w, d), lineMat);
      line.rotation.x = -Math.PI / 2;
      line.position.set(x, 0.006, z);
      this.group.add(line);
    }
    const circle = new THREE.Mesh(new THREE.RingGeometry(0.42, 0.44, 32), lineMat);
    circle.rotation.x = -Math.PI / 2;
    circle.position.y = 0.006;
    this.group.add(circle);
    for (const side of [-1, 1]) {
      for (const z of [0.3, 2.9]) {
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.42, 8), lineMat);
        post.position.set(side * 2.28, 0.21, z);
        this.group.add(post);
      }
    }

    const white = new THREE.MeshBasicMaterial({ color: '#f7fafb' });
    const dark = new THREE.MeshBasicMaterial({ color: '#30343b' });
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(0.14, 18, 12), white);
    this.ballMesh.add(sphere);
    for (let i = 0; i < 5; i++) {
      const angle = (i / 5) * Math.PI * 2;
      const patch = new THREE.Mesh(new THREE.CircleGeometry(0.042, 6), dark);
      patch.position.set(Math.cos(angle) * 0.095, Math.sin(angle) * 0.095, 0.103);
      this.ballMesh.add(patch);
    }
    this.ballMesh.position.y = 0.15;
    this.group.add(this.ballMesh);

    this.group.visible = false;
    this.group.renderOrder = 26;
  }

  private connect(): void {
    // 场景切走再切回时旧通道已关；重建前先关掉，避免重复投递。
    this.channel?.close();
    try {
      this.channel = new BroadcastChannel(CHANNEL);
      this.channel.onmessage = (event: MessageEvent<SoccerMsg>) => this.onMessage(event.data);
      this.say('hello');
    } catch (_) {
      // 宿主不允许 BroadcastChannel：单人颠球，物理仍然在本窗口跑。
      this.channel = null;
      this.isHost = true;
    }
    this.refreshScreen();
  }

  private say(msg: SoccerMsg): void {
    this.channel?.postMessage(msg);
  }

  private async refreshScreen(): Promise<void> {
    const provider = (window as unknown as Record<string, unknown>).__kurocatScreen;
    if (typeof provider !== 'function') return;
    try {
      const rect = await (provider as () => Promise<ScreenRect | null>)();
      if (!rect) return;
      const center = normalizeScreen(rect);
      this.myScreen.x = center.x;
      this.myScreen.y = center.y;
      this.say({ t: 'beat', id: this.id, x: center.x, y: center.y, color: this.color });
    } catch (_) { /* 没有窗口坐标就按屏幕中心处理 */ }
  }

  private onMessage(msg: SoccerMsg): void {
    if (!msg || msg.id === this.id) return;
    const now = Date.now();
    if (msg.t === 'hello' || msg.t === 'beat') {
      this.peers.set(msg.id, { id: msg.id, x: msg.x, y: msg.y, color: msg.color, last: now });
      if (msg.t === 'hello') {
        // 先开的窗口发 hello 时对方还没建通道；收到招呼就回一声，双方才能对上。
        this.say({ t: 'beat', id: this.id, x: this.myScreen.x, y: this.myScreen.y, color: this.color });
        if (this.isHost) {
          // 新猫进来时把当前球状态告诉它，避免各自看到不同的位置。
          this.say({ t: 'ball', x: this.ball.x, y: this.ball.y, vx: this.ball.vx, vy: this.ball.vy });
        }
      }
    } else if (msg.t === 'bye') {
      this.peers.delete(msg.id);
    } else if (msg.t === 'ball') {
      if (!this.isHost) {
        this.ball.x = msg.x;
        this.ball.y = msg.y;
        this.ball.vx = msg.vx;
        this.ball.vy = msg.vy;
      }
    } else if (msg.t === 'kick') {
      if (this.isHost) this.applyKick(msg.id, msg.power);
    }
  }

  private electHost(): void {
    let host = this.id;
    for (const peer of this.peers.values()) {
      if (peer.id < host) host = peer.id;
    }
    const was = this.isHost;
    this.isHost = host === this.id;
    if (!was && this.isHost) {
      this.ball.vx = (Math.random() - 0.5) * 0.2;
      this.ball.vy = (Math.random() - 0.5) * 0.12;
    }
  }

  private computeBounds(): void {
    const b = this.bounds;
    b.minX = this.myScreen.x - 0.18;
    b.maxX = this.myScreen.x + 0.18;
    b.minY = this.myScreen.y - 0.14;
    b.maxY = this.myScreen.y + 0.14;
    for (const peer of this.peers.values()) {
      b.minX = Math.min(b.minX, peer.x - 0.1);
      b.maxX = Math.max(b.maxX, peer.x + 0.1);
      b.minY = Math.min(b.minY, peer.y - 0.08);
      b.maxY = Math.max(b.maxY, peer.y + 0.08);
    }
    // 屏幕外飘得太远时收回来，避免球永远追不到。
    b.minX = Math.max(0.02, b.minX);
    b.maxX = Math.min(0.98, b.maxX);
    b.minY = Math.max(0.03, b.minY);
    b.maxY = Math.min(0.97, b.maxY);
  }

  private applyKick(fromId: string, power: number): void {
    const peer = this.peers.get(fromId) || (fromId === this.id
      ? { id: this.id, x: this.myScreen.x, y: this.myScreen.y, color: this.color, last: Date.now() }
      : null);
    if (!peer) return;
    const dx = this.ball.x - peer.x;
    const dy = this.ball.y - peer.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 0.16) return;
    const nx = dist > 0.001 ? dx / dist : 1;
    const ny = dist > 0.001 ? dy / dist : 0;
    this.ball.vx = nx * power + (Math.random() - 0.5) * 0.08;
    this.ball.vy = ny * power + (Math.random() - 0.5) * 0.06;
  }

  private stepBall(dt: number): void {
    this.computeBounds();
    const b = this.bounds;
    const ball = this.ball;
    ball.vx *= 0.994;
    ball.vy *= 0.994;
    ball.x += ball.vx * dt;
    ball.y += ball.vy * dt;
    // 上下边界反弹，左右是球门：进球后回到中圈重新开球。
    if (ball.y < b.minY) { ball.y = b.minY; ball.vy = Math.abs(ball.vy) * 0.86; }
    if (ball.y > b.maxY) { ball.y = b.maxY; ball.vy = -Math.abs(ball.vy) * 0.86; }
    if (ball.x < b.minX || ball.x > b.maxX) {
      ball.x = (b.minX + b.maxX) / 2;
      ball.y = (b.minY + b.maxY) / 2;
      ball.vx = (Math.random() < 0.5 ? 1 : -1) * 0.18;
      ball.vy = (Math.random() - 0.5) * 0.12;
      this.goalFlash = 0.6;
    }
    if (Math.hypot(ball.vx, ball.vy) < 0.035) {
      ball.vx += (Math.random() - 0.5) * 0.06;
      ball.vy += (Math.random() - 0.5) * 0.04;
    }
  }

  /** 屏幕归一化坐标 → 本窗口球场的世界坐标。 */
  private toLocal(x: number, y: number): THREE.Vector3 {
    const b = this.bounds;
    const scale = Math.min(3.6 / Math.max(0.08, b.maxX - b.minX), 2.4 / Math.max(0.08, b.maxY - b.minY));
    return this.ballLocal.set(
      this.home.x + (x - (b.minX + b.maxX) / 2) * scale,
      0,
      this.home.z + 1.6 + (y - (b.minY + b.maxY) / 2) * scale,
    );
  }

  private updateVisuals(ctx: SceneExtensionContext): void {
    const pos = this.toLocal(this.ball.x, this.ball.y);
    this.ballMesh.position.set(pos.x, 0.15 + Math.abs(Math.sin(ctx.elapsed * 7)) * 0.015, pos.z);
    this.ballMesh.rotation.z -= this.ball.vx * ctx.dt * 9;
    this.ballMesh.rotation.x += this.ball.vy * ctx.dt * 7;

    const alive = new Set<string>();
    for (const peer of this.peers.values()) {
      if (Date.now() - peer.last > 6000) continue;
      alive.add(peer.id);
      let proxy = this.proxies.get(peer.id);
      if (!proxy) {
        proxy = makeProxyCat(peer.color);
        this.proxies.set(peer.id, proxy);
        this.group.add(proxy);
      }
      const p = this.toLocal(peer.x, peer.y);
      proxy.position.set(p.x, 0, p.z);
      proxy.rotation.y = Math.atan2(this.ball.y - peer.y, this.ball.x - peer.x) - Math.PI / 2;
      proxy.position.y = Math.abs(Math.sin(ctx.elapsed * 6 + peer.x * 20)) * 0.025;
    }
    for (const [key, proxy] of this.proxies) {
      if (!alive.has(key)) {
        this.group.remove(proxy);
        this.proxies.delete(key);
      }
    }

    // 幽灵猫：在球周围绕圈追球，看起来像另外几只猫在场上抢
    let index = 0;
    const total = Math.max(1, this.ghosts.size);
    for (const ghost of this.ghosts.values()) {
      const angle = ctx.elapsed * 0.9 + ghost.phase + (index / total) * Math.PI * 2;
      const radius = 0.34 + Math.sin(ctx.elapsed * 0.7 + ghost.phase) * 0.05;
      const x = this.ball.x + Math.cos(angle) * radius;
      const y = this.ball.y + Math.sin(angle) * radius * 0.7;
      const p = this.toLocal(x, y);
      ghost.proxy.position.set(p.x, Math.abs(Math.sin(ctx.elapsed * 5 + ghost.phase)) * 0.03, p.z);
      ghost.proxy.rotation.y = Math.atan2(this.ball.y - y, this.ball.x - x) - Math.PI / 2;
      index += 1;
    }
    if (this.goalFlash > 0) this.goalFlash = Math.max(0, this.goalFlash - ctx.dt);
  }

  /**
   * 互动场景：成员猫的窗口会被收起，由主窗口用「幽灵猫」代替它们出现在球场上。
   * 传空数组即清空。
   */
  public setLocalGhosts(list: Array<{ id: string; color?: string }>): void {
    for (const item of this.ghosts.values()) this.group.remove(item.proxy);
    this.ghosts.clear();
    list.forEach((item, index) => {
      const proxy = makeProxyCat(item.color || GHOST_COLORS[index % GHOST_COLORS.length]);
      // 幽灵猫和主猫在同一个窗口里，尺寸要接近真猫才像「一起玩」
      proxy.scale.setScalar(1.5);
      this.group.add(proxy);
      this.ghosts.set(item.id, { proxy, phase: Math.random() * Math.PI * 2 });
    });
  }

  public setEnabled(on: boolean): void {
    const was = this.enabled;
    this.enabled = Boolean(on);
    if (!this.enabled) {
      this.group.visible = false;
      this.phase = 'wait';
      this.phaseTime = 0;
      for (const proxy of this.proxies.values()) this.group.remove(proxy);
      this.proxies.clear();
      this.say({ t: 'bye', id: this.id });
      this.channel?.close();
      this.channel = null;
      return;
    }
    if (!was) {
      this.group.visible = true;
      this.connect();
      if (this.attached) this.startRound();
      else this.pendingEnable = true;
    }
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public active(): boolean {
    return this.enabled && this.phase === 'play';
  }

  public hideDesk(): boolean {
    return true;
  }

  private startRound(): void {
    this.phase = 'play';
    this.phaseTime = 0;
    this.ball.x = (this.bounds.minX + this.bounds.maxX) / 2;
    this.ball.y = (this.bounds.minY + this.bounds.maxY) / 2;
    this.ball.vx = (Math.random() < 0.5 ? 1 : -1) * 0.22;
    this.ball.vy = (Math.random() - 0.5) * 0.12;
    this.kickCooldown = 0;
  }

  public step(ctx: SceneExtensionContext): void {
    if (!this.attached) {
      this.attached = true;
      this.home.copy(ctx.home);
      this.group.position.set(0, 0, 0);
      ctx.scene.add(this.group);
      this.connect();
      if (this.pendingEnable) {
        this.pendingEnable = false;
        this.setEnabled(true);
      }
      return;
    }
    if (!this.enabled) return;

    const inputHappened = this.lastInputTick >= 0 && ctx.inputTick !== this.lastInputTick;
    this.lastInputTick = ctx.inputTick;
    if (inputHappened && this.phase === 'play') {
      this.phase = 'freeze';
      this.phaseTime = 0;
      this.nextAt = ctx.idleSec + IDLE_TRIGGER_SEC;
      this.say({ t: 'bye', id: this.id });
    }

    this.phaseTime += ctx.dt;
    if (this.phase === 'wait' && ctx.idleSec >= this.nextAt) {
      this.startRound();
    } else if (this.phase === 'freeze' && this.phaseTime >= 1.2) {
      this.phase = 'wait';
      this.phaseTime = 0;
      this.nextAt = Math.max(this.nextAt, ctx.idleSec + IDLE_TRIGGER_SEC);
    }

    if (this.phase === 'play') {
      this.screenRefreshIn -= ctx.dt;
      if (this.screenRefreshIn <= 0) {
        this.screenRefreshIn = 3;
        void this.refreshScreen();
      }
      this.electHost();
      this.heartbeatIn -= ctx.dt;
      if (this.heartbeatIn <= 0) {
        this.heartbeatIn = 1.5;
        this.say({ t: 'beat', id: this.id, x: this.myScreen.x, y: this.myScreen.y, color: this.color });
      }
      for (const [key, peer] of this.peers) {
        if (Date.now() - peer.last > 8000) this.peers.delete(key);
      }
      if (this.isHost) {
        this.stepBall(ctx.dt);
        this.broadcastIn -= ctx.dt;
        if (this.broadcastIn <= 0) {
          this.broadcastIn = 1 / 30;
          this.say({ t: 'ball', x: this.ball.x, y: this.ball.y, vx: this.ball.vx, vy: this.ball.vy });
        }
      } else {
        this.computeBounds();
      }

      this.kickCooldown = Math.max(0, this.kickCooldown - ctx.dt);
      this.kickAnim = Math.max(0, this.kickAnim - ctx.dt);
      const dist = Math.hypot(this.ball.x - this.myScreen.x, this.ball.y - this.myScreen.y);
      if (dist < 0.11 && this.kickCooldown <= 0) {
        const power = 0.34 + Math.random() * 0.2;
        this.say({ t: 'kick', id: this.id, power });
        if (this.isHost) this.applyKick(this.id, power);
        this.kickCooldown = 0.75;
        this.kickAnim = 0.38;
      }
      this.updateVisuals(ctx);
    }
  }

  /** 球靠近本猫时伸爪踢；平时轻微张开保持平衡。 */
  public pawTarget(side: 'L' | 'R'): THREE.Vector3 | null {
    if (!this.enabled || this.phase !== 'play') return null;
    const dir = side === 'L' ? -1 : 1;
    const reach = this.kickAnim > 0 ? 0.34 * (this.kickAnim / 0.38) : 0;
    this.pawOut.set(
      this.home.x + dir * (0.36 + reach),
      0.44 + reach * 0.35,
      this.home.z + 0.42 + reach * 0.5,
    );
    return this.pawOut;
  }

  /** 盯着球看。 */
  public gazeTarget(): THREE.Vector3 | null {
    if (!this.enabled || this.phase !== 'play') return null;
    this.gazeOut.copy(this.ballMesh.position);
    return this.gazeOut;
  }
}
