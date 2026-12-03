/**
 * 大肥鱼 2D 引擎的音效入口。
 *
 * 2D 这份 vendored 源码里没有 audio.ts，构建时把 `./audio` 重定向到这里，
 * 由它转发到 `upstream3d/audio.ts` 的上游原版实现（真实 mp3 + WebAudio 图）。
 * 2D 调的是同一组 API 的子集（setPurrIntensity / playSoftLand / playTailFlick /
 * playTreat* / playBoopSneeze / playDizzy），所以直接复用即可。
 * `sampleTailYowlMouth` 上游 2D 版返回 null（不驱动嘴型）。
 */
export { catAudio } from '../../upstream3d/audio';

export function sampleTailYowlMouth(): null {
  return null;
}
