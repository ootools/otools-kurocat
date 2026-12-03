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

  constructor() {
    const topMat = new THREE.MeshBasicMaterial({ color: '#c9a479' });
    const frontMat = new THREE.MeshBasicMaterial({ color: '#a67d54' });
    const edgeMat = new THREE.MeshBasicMaterial({ color: '#8d6747' });
    const grainMat = new THREE.MeshBasicMaterial({ color: '#b89068', transparent: true, opacity: 0.55 });
    this.materials.push(topMat, frontMat, edgeMat, grainMat);

    const top = new THREE.Mesh(new THREE.BoxGeometry(3.0, 0.08, 1.25), topMat);
    top.position.set(-0.10, -0.04, 1.02);
    const front = new THREE.Mesh(new THREE.BoxGeometry(3.0, 0.10, 0.055), frontMat);
    front.position.set(-0.10, -0.05, 1.65);
    const rightEdge = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.10, 1.25), edgeMat);
    rightEdge.position.set(1.40, -0.05, 1.02);
    this.group.add(top, front, rightEdge);
    for (const z of [0.72, 1.02, 1.32]) {
      const grain = new THREE.Mesh(new THREE.PlaneGeometry(2.9, 0.018), grainMat);
      grain.rotation.x = -Math.PI / 2;
      grain.position.set(-0.10, 0.001, z);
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
