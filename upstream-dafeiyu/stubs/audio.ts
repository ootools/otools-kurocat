// OTools 插件里不做 mp3 音效（与 3D 引擎的 stub 策略一致）。
export const catAudio = new Proxy({}, { get: () => () => {} }) as any;
export const sampleTailYowlMouth = () => null;
