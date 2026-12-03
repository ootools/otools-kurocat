/**
 * 大肥鱼 2D 引擎的音效：复用 3D 那边的 WebAudio 合成实现。
 *
 * 上游 catEngine.ts 调的是同一组 API（setPurrIntensity / playSoftLand /
 * playTailFlick / playTreat* / playBoopSneeze / playDizzy），所以这里直接转发，
 * 不再单独维护一份；`sampleTailYowlMouth` 上游 2D 版返回 null（不驱动嘴型）。
 */
export { catAudio } from '../../upstream3d/stubs/audio';

export function sampleTailYowlMouth(): null {
  return null;
}
