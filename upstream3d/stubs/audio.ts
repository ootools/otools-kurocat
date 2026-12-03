/**
 * 插件自带的 WebAudio 合成音效（顶替上游 `audio.ts`）。
 *
 * 上游 `audio.ts` 依赖 `mp3?url` 与 `import.meta.glob`（Vite 专属），
 * 而插件用 esbuild 打包、音频资源也没随包，所以原来这里是零依赖替身（全 no-op）：
 * 结果是呼噜、打字音效、落地/猫条音全部静音。这里用纯合成实现同一组 API，
 * `catEngine3d.ts` 与 `driver.ts` 的调用处一行都不用改。
 *
 * 浏览器/WebView 的自动播放策略会挂起 AudioContext，所以第一次 pointerdown /
 * keydown 时会补一次 resume；每次发声前也会尝试恢复。
 */

type PurrTone = 'normal' | 'chin' | 'knead';

/** 猫呼噜的脉冲频率（上游 24.5Hz）。 */
const PURR_HZ = 24.5;

const clamp01 = (value: number): number =>
  Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));

class CatAudio {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noise: AudioBuffer | null = null;

  private enabled = true;
  private muted = false;
  private volume = 1;
  private typingEnabled = false;
  private idlePurrEnabled = false;

  private purr: {
    gain: GainNode;
    depth: GainNode;
    source: AudioBufferSourceNode;
    lfo: OscillatorNode;
  } | null = null;

  constructor() {
    // 自动播放策略：拿到第一次用户手势后解锁音频。
    if (typeof window === 'undefined') return;
    const unlock = () => this.resume();
    for (const event of ['pointerdown', 'keydown', 'touchstart'] as const) {
      window.addEventListener(event, unlock, { passive: true });
    }
  }

  // ── 生命周期与音量 ──────────────────────────────────────────────────
  private masterLevel(): number {
    return this.enabled && !this.muted ? clamp01(this.volume) : 0;
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor = window.AudioContext
      || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    const ctx = new Ctor();
    const master = ctx.createGain();
    master.gain.value = this.masterLevel();
    master.connect(ctx.destination);
    this.ctx = ctx;
    this.master = master;
    // 一段可复用的白噪声，打字/落地/喷气都从它派生。
    const length = Math.floor(ctx.sampleRate * 0.5);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
    this.noise = buffer;
    return ctx;
  }

  private refreshMaster(): void {
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.masterLevel(), this.ctx.currentTime, 0.03);
    }
  }

  private resume(): void {
    const ctx = this.ctx;
    if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => {});
  }

  public onSystemResume(): void {
    this.resume();
  }

  public setMasterVolume(volume: number): void {
    this.volume = clamp01(volume);
    this.refreshMaster();
  }

  public setMuted(muted: boolean): void {
    this.muted = !!muted;
    this.refreshMaster();
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled !== false;
    this.refreshMaster();
    if (!this.enabled) this.applyPurr(0);
  }

  public setIdlePurrEnabled(enabled: boolean): void {
    this.idlePurrEnabled = !!enabled;
  }

  public setTypingSoundEnabled(enabled: boolean): void {
    this.typingEnabled = !!enabled;
  }

  // ── 合成基元 ────────────────────────────────────────────────────────
  private output(pan: number): AudioNode | null {
    const ctx = this.ctx;
    if (!ctx || !this.master) return null;
    if (!pan || typeof ctx.createStereoPanner !== 'function') return this.master;
    const panner = ctx.createStereoPanner();
    panner.pan.value = Math.max(-1, Math.min(1, pan));
    panner.connect(this.master);
    return panner;
  }

  /** 总开关/静音/音量为 0 时直接不建图，省掉一次合成开销。 */
  private audible(): boolean {
    return this.enabled && !this.muted && this.volume > 0;
  }

  /** 一段带包络的振荡音；freqTo 给了就做滑音。 */
  private tone(options: {
    freq: number;
    freqTo?: number;
    dur: number;
    gain?: number;
    type?: OscillatorType;
    pan?: number;
    delay?: number;
  }): void {
    if (!this.audible()) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    this.resume();
    const out = this.output(options.pan ?? 0);
    if (!out) return;
    const start = ctx.currentTime + (options.delay ?? 0);
    const dur = Math.max(0.02, options.dur);
    const peak = Math.max(0.0001, options.gain ?? 0.08);
    const osc = ctx.createOscillator();
    osc.type = options.type ?? 'sine';
    osc.frequency.setValueAtTime(Math.max(20, options.freq), start);
    if (options.freqTo) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, options.freqTo), start + dur);
    }
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(peak, start + Math.min(0.012, dur * 0.3));
    env.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    osc.connect(env);
    env.connect(out);
    osc.start(start);
    osc.stop(start + dur + 0.02);
  }

  /** 一段带包络的滤波噪声（敲击/喷气/落地）。 */
  private burst(options: {
    dur: number;
    freq?: number;
    q?: number;
    gain?: number;
    pan?: number;
    type?: BiquadFilterType;
  }): void {
    if (!this.audible()) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.noise) return;
    this.resume();
    const out = this.output(options.pan ?? 0);
    if (!out) return;
    const start = ctx.currentTime;
    const dur = Math.max(0.02, options.dur);
    const source = ctx.createBufferSource();
    source.buffer = this.noise;
    const filter = ctx.createBiquadFilter();
    filter.type = options.type ?? 'bandpass';
    filter.frequency.value = options.freq ?? 1600;
    filter.Q.value = options.q ?? 1.2;
    const env = ctx.createGain();
    const peak = Math.max(0.0001, options.gain ?? 0.06);
    env.gain.setValueAtTime(peak, start);
    env.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    source.connect(filter);
    filter.connect(env);
    env.connect(out);
    source.start(start);
    source.stop(start + dur + 0.02);
  }

  // ── 呼噜 ────────────────────────────────────────────────────────────
  private ensurePurr(): void {
    const ctx = this.ensureContext();
    if (!ctx || !this.master || this.purr) return;
    // 布朗噪声比白噪声更接近胸腔共鸣
    const length = Math.floor(ctx.sampleRate * 2);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    let last = 0;
    for (let i = 0; i < length; i += 1) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.02 * white) / 1.02;
      data[i] = last * 3.2;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 460;
    lowpass.Q.value = 0.6;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    // 24.5Hz 脉冲：用一个低频振荡器调制音量，模拟呼噜的断续感
    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = PURR_HZ;
    const depth = ctx.createGain();
    depth.gain.value = 0;
    lfo.connect(depth);
    depth.connect(gain.gain);
    source.connect(lowpass);
    lowpass.connect(gain);
    gain.connect(this.master);
    source.start();
    lfo.start();
    this.purr = { gain, depth, source, lfo };
  }

  private applyPurr(intensity: number): void {
    if (!this.ctx) return;
    const value = clamp01(intensity);
    if (value <= 0.001) {
      if (this.purr) {
        const now = this.ctx.currentTime;
        this.purr.gain.gain.setTargetAtTime(0, now, 0.08);
        this.purr.depth.gain.setTargetAtTime(0, now, 0.08);
      }
      return;
    }
    this.ensurePurr();
    if (!this.purr) return;
    const now = this.ctx.currentTime;
    this.purr.gain.gain.setTargetAtTime(value * 0.34, now, 0.05);
    this.purr.depth.gain.setTargetAtTime(value * 0.26, now, 0.05);
  }

  public setPurrIntensity(intensity: number, tone: PurrTone = 'normal'): void {
    if (!this.enabled || this.muted) {
      this.applyPurr(0);
      return;
    }
    // 待机踩奶的呼噜受「待机呼噜」开关控制；摸头/下巴不受影响。
    if (tone === 'knead' && !this.idlePurrEnabled) {
      this.applyPurr(0);
      return;
    }
    const boost = tone === 'chin' ? 1.15 : 1;
    this.applyPurr(clamp01(intensity) * boost);
  }

  // ── 打字 / 鼠标 ─────────────────────────────────────────────────────
  public playKeyDown(vk: number, pan = 0): void {
    if (!this.typingEnabled) return;
    // 键码扰动一点音高，连续打字不会像机关枪一样单调
    const spread = ((vk % 7) - 3) * 26;
    this.burst({ dur: 0.035, freq: 2100 + spread, q: 1.6, gain: 0.075, pan });
    this.tone({ freq: 240 + spread, freqTo: 150, dur: 0.04, gain: 0.035, type: 'triangle', pan });
  }

  public playKeyUp(_vk: number, pan = 0): void {
    if (!this.typingEnabled) return;
    this.burst({ dur: 0.022, freq: 1500, q: 2.2, gain: 0.035, pan });
  }

  public playMouseDown(_button: string): void {
    if (!this.typingEnabled) return;
    this.burst({ dur: 0.04, freq: 900, q: 1.4, gain: 0.06 });
    this.tone({ freq: 190, freqTo: 120, dur: 0.05, gain: 0.04, type: 'triangle' });
  }

  public playMouseUp(_button: string): void {
    if (!this.typingEnabled) return;
    this.burst({ dur: 0.025, freq: 1300, q: 2, gain: 0.03 });
  }

  // ── 动作音效 ────────────────────────────────────────────────────────
  public playBoopSneeze(): void {
    this.burst({ dur: 0.16, freq: 900, q: 0.8, gain: 0.09, type: 'bandpass' });
    this.tone({ freq: 620, freqTo: 300, dur: 0.14, gain: 0.05, type: 'triangle', delay: 0.02 });
  }

  public playSoftLand(): void {
    this.tone({ freq: 150, freqTo: 70, dur: 0.16, gain: 0.11, type: 'sine' });
    this.burst({ dur: 0.08, freq: 420, q: 0.9, gain: 0.05, type: 'lowpass' });
  }

  public playDizzy(): void {
    // 两个略失谐的音交替，做出「转圈」的晕感
    this.tone({ freq: 320, freqTo: 280, dur: 0.32, gain: 0.05, type: 'sine' });
    this.tone({ freq: 336, freqTo: 292, dur: 0.32, gain: 0.045, type: 'sine', delay: 0.05 });
  }

  public playTailFlick(escalated = false, onYowlStart?: () => void): void {
    // 尾巴甩动的风声：噪声中心频率往上扫
    this.burst({ dur: 0.14, freq: 1200, q: 1.1, gain: escalated ? 0.09 : 0.06 });
    if (!escalated) return;
    onYowlStart?.();
    this.tone({ freq: 520, freqTo: 880, dur: 0.18, gain: 0.07, type: 'sawtooth' });
    this.tone({ freq: 880, freqTo: 460, dur: 0.22, gain: 0.06, type: 'sawtooth', delay: 0.18 });
  }

  public stopTailPokeYowl(): void {
    /* 合成版没有常驻的尾巴嚎叫循环，无需停止 */
  }

  public playTreatLick(): void {
    for (let i = 0; i < 3; i += 1) {
      this.burst({ dur: 0.05, freq: 1800 + i * 120, q: 2.4, gain: 0.05 });
    }
  }

  public playTreatSwat(): void {
    this.tone({ freq: 220, freqTo: 90, dur: 0.12, gain: 0.1, type: 'triangle' });
    this.burst({ dur: 0.06, freq: 700, q: 1, gain: 0.06, type: 'lowpass' });
  }

  public playTreatFinish(): void {
    this.tone({ freq: 660, dur: 0.12, gain: 0.06 });
    this.tone({ freq: 880, dur: 0.16, gain: 0.06, delay: 0.1 });
  }

  public playAgentNotice(kind: 'done' | 'waiting' | 'error'): void {
    const notes = kind === 'done' ? [784, 1047] : kind === 'error' ? [392, 311] : [523, 440];
    this.tone({ freq: notes[0], dur: 0.14, gain: 0.06 });
    this.tone({ freq: notes[1], dur: 0.18, gain: 0.06, delay: 0.12 });
  }

  public prewarmHandoverYowl(): void {
    /* 合成版没有 mp3 需要预热 */
  }

  public stopHandoverYowl(): void {
    /* 同上 */
  }

  public playHandoverSquabble(
    _a?: string,
    _b?: string,
    _length?: 'short' | 'long',
  ): void {
    this.tone({ freq: 700, freqTo: 520, dur: 0.09, gain: 0.05, type: 'square' });
    this.tone({ freq: 620, freqTo: 760, dur: 0.09, gain: 0.045, type: 'square', delay: 0.1 });
  }
}

/** 上游用真实音频采样算张嘴幅度；合成版保持闭嘴，避免出现诡异的嘴型。 */
export function sampleTailYowlMouth(_elapsedSec: number): { open: number; width: number } {
  return { open: 0, width: 0 };
}

export const catAudio = new CatAudio();
