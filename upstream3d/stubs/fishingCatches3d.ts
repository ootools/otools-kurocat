// 插件裁剪：钓鱼/皇冠挂件不在本插件范围。
import * as THREE from 'three';
export const WEARABLE_CROWN_CALIBRATION = {
  scale: 1,
  position: [0, 0, 0] as [number, number, number],
  rotation: [0, 0, 0] as [number, number, number],
};
export function buildRoyalCrown3D(): THREE.Group { return new THREE.Group(); }
