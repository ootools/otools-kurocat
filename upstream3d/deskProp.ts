/**
 * 插件场景共用的桌面道具：切入「键盘以外」的场景时用它替换上游的键盘鼠标。
 *
 * 整体以 home 为原点建模（attach 时 placeAt），尺寸与原键盘占位一致。
 * 纯程序化 Three.js 几何 + MeshBasicMaterial，不改上游渲染链。
 */
import * as THREE from 'three';

export class DeskProp {
  public readonly group = new THREE.Group();
  private readonly materials: THREE.Material[] = [];

  /**
   * @param rightEdge 桌面右沿的 X（相对 home）。推杯子场景用较小的值，
   *   保证杯子越过桌沿掉落时仍在画面内；默认 1.40 保持原键盘占位宽度。
   */
  constructor(rightEdge = 1.40) {
    const leftEdge = -1.60;
    const width = rightEdge - leftEdge;
    const centerX = (leftEdge + rightEdge) / 2;
    const topMat = new THREE.MeshBasicMaterial({ color: '#c9a479' });
    const frontMat = new THREE.MeshBasicMaterial({ color: '#a67d54' });
    const edgeMat = new THREE.MeshBasicMaterial({ color: '#8d6747' });
    const grainMat = new THREE.MeshBasicMaterial({ color: '#b89068', transparent: true, opacity: 0.55 });
    this.materials.push(topMat, frontMat, edgeMat, grainMat);

    const top = new THREE.Mesh(new THREE.BoxGeometry(width, 0.08, 1.25), topMat);
    top.position.set(centerX, -0.04, 1.02);
    const front = new THREE.Mesh(new THREE.BoxGeometry(width, 0.10, 0.055), frontMat);
    front.position.set(centerX, -0.05, 1.65);
    const rightEdgeMesh = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.10, 1.25), edgeMat);
    rightEdgeMesh.position.set(rightEdge, -0.05, 1.02);
    this.group.add(top, front, rightEdgeMesh);
    for (const z of [0.72, 1.02, 1.32]) {
      const grain = new THREE.Mesh(new THREE.PlaneGeometry(width - 0.1, 0.018), grainMat);
      grain.rotation.x = -Math.PI / 2;
      grain.position.set(centerX, 0.001, z);
      this.group.add(grain);
    }
    this.group.renderOrder = 25;
    this.group.visible = false;
  }

  public placeAt(home: THREE.Vector3): void {
    this.group.position.set(home.x, home.y, home.z);
  }

  public setVisible(on: boolean): void {
    this.group.visible = on;
  }

  public dispose(): void {
    this.group.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      mesh.geometry?.dispose();
    });
    for (const mat of this.materials) mat.dispose();
    this.group.clear();
  }
}
