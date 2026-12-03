// 插件裁剪：桌面换班舞台不在本插件范围。
import type * as THREE from 'three';
export interface HandoverStageHost {
  [key: string]: unknown;
}
export class HandoverStage {
  constructor(..._args: unknown[]) {}
  public getSprite(): THREE.Object3D | null { return null; }
  public dispose(): void {}
}
