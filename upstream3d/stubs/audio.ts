// 插件裁剪：上游 audio.ts 依赖 mp3?url 与 handover 音频，这里提供零依赖替身。
export function sampleTailYowlMouth(_elapsedSec: number): { open: number; width: number } {
  return { open: 0, width: 0 };
}
const noop = () => {};
export const catAudio = new Proxy({} as Record<string, unknown>, {
  get() { return noop; },
});
