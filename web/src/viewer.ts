import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import {
  SparkRenderer,
  SplatEdit,
  SplatEditRgbaBlendMode,
  SplatEditSdf,
  SplatEditSdfType,
  SplatFileType,
  SplatMesh,
} from "@sparkjsdev/spark";
import { boxToSdf, coreBox, type CropOp, type StartView, type Vec3 } from "./edits";

/** Spark viewer that shows a .sog scene and previews crops without changing the file. */
export class Viewer {
  private renderer = new THREE.WebGLRenderer({ antialias: false });
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(60, 1, 0.01, 1000);
  private controls: OrbitControls;
  private mesh: SplatMesh | null = null;
  private crops = new THREE.Group();
  private preview: THREE.Box3Helper | null = null;
  private resizeObserver: ResizeObserver;

  private bounds: THREE.Box3 | null = null;
  /** Whether the user has moved the camera since the scene was framed. */
  interacted = false;
  /** Frames drawn since the scene was loaded. Browsers do not draw in background tabs. */
  framesSinceLoad = 0;

  constructor(
    private container: HTMLElement,
    private startView: StartView = { mode: "orbit" },
  ) {
    // 画面の舞台(style.cssの--stage)と同じ色にする。
    this.renderer.setClearColor("#141c22");
    // 既定(1)だとRetinaでは半分の解像度で描いて引き伸ばし、粗く見える。描画は画素数に比例して重いので2倍までにする。
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);
    this.scene.add(new SparkRenderer({ renderer: this.renderer }));
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.addEventListener("start", () => (this.interacted = true));
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.renderer.setAnimationLoop(() => {
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      this.framesSinceLoad++;
    });
  }

  async load(url: string): Promise<THREE.Box3> {
    this.mesh?.removeFromParent();
    this.mesh?.dispose();
    // 署名付きURLは末尾にクエリが付き、拡張子から形式を判定できないので明示する。
    const mesh = new SplatMesh({ url, fileType: SplatFileType.PCSOGSZIP });
    // COLMAPの座標系(y軸が下向き)を、three.js(y軸が上向き)に合わせてx軸まわりに180度回す。
    mesh.quaternion.set(1, 0, 0, 0);
    mesh.add(this.crops);
    this.scene.add(mesh);
    this.mesh = mesh;
    await mesh.initialized;
    // 学習は数千離れた位置にもGaussianを少し残す。すべてを囲む箱に合わせると、カメラが描画範囲(far)の外まで
    // 離れて何も映らないため、各軸の両端1%を除いた範囲に合わせる。切り抜きの箱の初期値もこの範囲にする。
    const axes: number[][] = [[], [], []];
    mesh.forEachSplat((_i, center) => center.toArray().forEach((v, axis) => axes[axis].push(v)));
    const { min, max } = coreBox(axes.map((values) => Float32Array.from(values)));
    const bounds = new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max));
    this.bounds = bounds;
    this.frame(bounds);
    this.framesSinceLoad = 0;
    return bounds;
  }

  /** Move the camera back to the initial view of the scene. */
  resetView(): void {
    if (this.bounds) this.frame(this.bounds);
  }

  /** JPEG of the current view, at most maxWidth pixels wide. */
  capture(maxWidth = 640): Promise<Blob> {
    // WebGLの描画結果は表示に使われた後に消えるので、描画した直後に同じ処理の中で写す。
    this.renderer.render(this.scene, this.camera);
    const source = this.renderer.domElement;
    const scale = Math.min(1, maxWidth / source.width);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(source.width * scale);
    canvas.height = Math.round(source.height * scale);
    canvas.getContext("2d")!.drawImage(source, 0, 0, canvas.width, canvas.height);
    return new Promise((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("capture failed"))), "image/jpeg", 0.85),
    );
  }

  /** Hide everything outside each box, the same result splat-transform produces when saving. */
  setCrops(ops: CropOp[]): void {
    this.crops.clear();
    for (const op of ops) {
      const { center, halfSize } = boxToSdf(op);
      const edit = new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY, softEdge: 0 });
      const sdf = new SplatEditSdf({ type: SplatEditSdfType.BOX, invert: true, opacity: 0, radius: 0 });
      sdf.position.set(...center);
      sdf.scale.set(...halfSize);
      edit.add(sdf);
      this.crops.add(edit);
    }
  }

  /** Draw the box being edited (in scene coordinates) or remove it. */
  setPreview(box: { min: number[]; max: number[] } | null): void {
    this.preview?.removeFromParent();
    this.preview = null;
    if (!box || !this.mesh) return;
    const box3 = new THREE.Box3(new THREE.Vector3(...box.min), new THREE.Vector3(...box.max));
    this.preview = new THREE.Box3Helper(box3, 0xffcc00);
    this.mesh.add(this.preview);
  }

  dispose(): void {
    this.renderer.setAnimationLoop(null);
    this.resizeObserver.disconnect();
    this.mesh?.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  private frame(bounds: THREE.Box3): void {
    this.interacted = false;
    this.mesh!.updateMatrixWorld(true);
    const world = bounds.clone().applyMatrix4(this.mesh!.matrixWorld);
    const center = world.getCenter(new THREE.Vector3());
    const size = world.getSize(new THREE.Vector3()).length();
    const toWorld = (v: Vec3) => new THREE.Vector3(...v).applyMatrix4(this.mesh!.matrixWorld);
    if (this.startView.mode === "inside") {
      // 自分を中心に回って撮ったシーンは、撮影した位置から最初のフレームの方向を見る。
      // OrbitControlsは注視点の周りを回るので、注視点をすぐ前に置いてその場で見回す操作にし、右ドラッグは床と平行に動かす。
      const position = toWorld(this.startView.position);
      const direction = toWorld(this.startView.target).sub(position).normalize();
      this.camera.position.copy(position);
      this.controls.target.copy(position).addScaledVector(direction, size * 0.02);
      this.controls.screenSpacePanning = false;
      this.controls.panSpeed = 4;
      this.controls.enableZoom = false;
      return;
    }
    if (this.startView.position && this.startView.target) {
      // 最初のフレームを撮った位置から被写体(全カメラの視線が集まる点)を見る。
      this.camera.position.copy(toWorld(this.startView.position));
      this.controls.target.copy(toWorld(this.startView.target));
    } else {
      // 位置のない古いシーン。重力の向きに合わせてあるので(sfmのalign_up)、被写体と同じ高さから水平に見る。
      this.camera.position.copy(center).add(new THREE.Vector3(0, 0, size * 0.8));
      this.controls.target.copy(center);
    }
    this.controls.screenSpacePanning = true;
    this.controls.panSpeed = 1;
    this.controls.enableZoom = true;
  }

  private resize(): void {
    const { clientWidth: width, clientHeight: height } = this.container;
    this.renderer.setSize(width, height);
    this.camera.aspect = width / Math.max(height, 1);
    this.camera.updateProjectionMatrix();
  }
}
