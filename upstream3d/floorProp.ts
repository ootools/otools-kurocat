/**
 * 插件场景共用的地面道具：给「地板上发生」的场景（如捉老鼠）替换掉上游键盘鼠标。
 *
 * 与 DeskProp（桌面）的区别：这是一整片木地板 + 一块椭圆地毯，猫和道具都站在地面高度。
 * 纯程序化 Three.js 几何 + MeshBasicMaterial，不改上游渲染链。
 */
import * as THREE from 'three';

export class FloorProp {
  public readonly group = new THREE.Group();
  private readonly materials: THREE.Material[] = [];

  constructor() {
    // 木地板：一条条深色/浅色交错的木板，沿 Z 方向铺开。
    const plankColors = ['#b98d60', '#c29668', '#ad8256', '#c49a6d', '#b58a5d'];
    const planks: THREE.Mesh[] = [];
    for (let i = 0; i < 9; i += 1) {
      const mat = new THREE.MeshBasicMaterial({ color: plankColors[i % plankColors.length] });
      this.materials.push(mat);
      const plank = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.06, 3.0), mat);
      plank.position.set((i - 4) * 0.52, -0.03, 1.0);
      planks.push(plank);
      // 木板之间的细缝
      if (i < 8) {
        const seamMat = new THREE.MeshBasicMaterial({ color: '#7d5c3a' });
        this.materials.push(seamMat);
        const seam = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.061, 3.0), seamMat);
        seam.position.set((i - 4) * 0.52 + 0.26, -0.029, 1.0);
        planks.push(seam);
      }
    }
    this.group.add(...planks);

    // 地毯：椭圆 + 一圈边框，老鼠就从地毯上跑过去。
    const carpetMat = new THREE.MeshBasicMaterial({ color: '#a24d52' });
    const borderMat = new THREE.MeshBasicMaterial({ color: '#d8b06a' });
    const centerMat = new THREE.MeshBasicMaterial({ color: '#b95b5e' });
    this.materials.push(carpetMat, borderMat, centerMat);
    const border = new THREE.Mesh(new THREE.CircleGeometry(1, 48), borderMat);
    border.rotation.x = -Math.PI / 2;
    border.scale.set(1.72, 0.72, 1);
    border.position.set(0.02, 0.006, 1.18);
    const carpet = new THREE.Mesh(new THREE.CircleGeometry(1, 48), carpetMat);
    carpet.rotation.x = -Math.PI / 2;
    carpet.scale.set(1.62, 0.64, 1);
    carpet.position.set(0.02, 0.008, 1.18);
    const center = new THREE.Mesh(new THREE.CircleGeometry(1, 48), centerMat);
    center.rotation.x = -Math.PI / 2;
    center.scale.set(1.40, 0.50, 1);
    center.position.set(0.02, 0.010, 1.18);
    this.group.add(border, carpet, center);

    // 地毯两侧的流苏小点，增加一点「家」的感觉。
    const fringeMat = new THREE.MeshBasicMaterial({ color: '#e6cf9a' });
    this.materials.push(fringeMat);
    for (let i = 0; i < 9; i += 1) {
      const x = -1.5 + i * 0.38;
      for (const z of [0.46, 1.90]) {
        const fringe = new THREE.Mesh(new THREE.CircleGeometry(0.028, 10), fringeMat);
        fringe.rotation.x = -Math.PI / 2;
        fringe.position.set(x, 0.011, z);
        this.group.add(fringe);
      }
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
