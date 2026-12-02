import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { catalog, loadCatalog, modelUrl, type ModelEntry } from "./catalog";
import { captureRig, buildSwap, applySwap, resetRig, type Rig, type Swap } from "./swap";
import { MX_DEFAULTS, mxUniforms, classifyPart, createMxMaterial, createMxOutlineMaterial, setMxLight } from "./mx";
import { GIFEncoder, quantize, applyPalette } from "gifenc";
import UPNG from "upng-js";
import { Muxer, ArrayBufferTarget } from "mp4-muxer";

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const n = document.getElementById(id);
  if (!n) throw new Error(`Missing #${id}`);
  return n as T;
}

/* renderer / scene */
const viewport = el("viewport");
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.toneMapping = THREE.NoToneMapping;
viewport.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color("#0d1117");
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1000);
camera.position.set(0, 1.2, 3);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;

const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

const ambient = new THREE.AmbientLight(0xffffff, 1.9);
const keyLight = new THREE.DirectionalLight(0xffffff, 1.2);
keyLight.position.set(3, 6, 4);
const rimLight = new THREE.DirectionalLight(0x88aaff, 0.6);
rimLight.position.set(-4, 3, -5);
scene.add(ambient, keyLight, rimLight);
const grid = new THREE.GridHelper(10, 10, 0x30363d, 0x21262d);
scene.add(grid);

/* placeholder shown until a model is loaded: Blender's default cube */
const placeholder = new THREE.Mesh(
  new THREE.BoxGeometry(2, 2, 2),
  new THREE.MeshStandardMaterial({ color: 0x7a7a7a, roughness: 0.6, metalness: 0 }),
);
placeholder.position.y = 1;
scene.add(placeholder);
camera.position.set(4.5, 3.5, 6);
controls.target.set(0, 1, 0);
controls.update();
const emptyState = el("empty-state");
function hideEmptyState(): void {
  emptyState.classList.add("hidden");
}
el("btn-load-model").addEventListener("click", () => {
  if (btnModels.offsetParent !== null) openDrawer("models");
  else search.focus();
});

/* state */
const loader = new GLTFLoader();
let currentModel: THREE.Object3D | null = null;
let currentFile = "";
let mixer: THREE.AnimationMixer | null = null;
let ownClips: THREE.AnimationClip[] = [];
let activeClips: THREE.AnimationClip[] = [];
let currentAction: THREE.AnimationAction | null = null;
const clipCache = new Map<string, THREE.AnimationClip[]>();
const modelSize = new THREE.Vector3();
const modelCenter = new THREE.Vector3();
const modelBox = new THREE.Box3();
type Prop = { obj: THREE.Mesh; off: boolean };
type BorrowedMouth = { mesh: THREE.SkinnedMesh; src: THREE.Mesh; orig: THREE.Material; toon: THREE.Material; mx: THREE.Material };
let targetRig: Rig | null = null;
let donorRig: Rig | null = null;
let swap: Swap | null = null;
let donorMixer: THREE.AnimationMixer | null = null;
let donorClips: THREE.AnimationClip[] = [];
let targetEquip: THREE.Mesh[] = [];
let donorProps: Prop[] = [];
let targetMouths: THREE.Mesh[] = [];
let donorMouths = new Map<string, THREE.Mesh>();
let borrowedMouths: BorrowedMouth[] = [];
let idleAction: THREE.AnimationAction | null = null;
let wantedClip = "";
let sourceScene: THREE.Group | null = null;

const BODY_NAME = /body|face|hair|eyemouth|eyebrow|^mouth_|halo|_eye|_mesh$/i;
const PROP_NAME = /weapon|prop|gun|bag|book|food|drink|icecream|item|shield|spanner|towel|dumbbell|bottle|machine|exo|armor|tray|tray|ball|bat|phone|bread/i;

function isPropMesh(m: THREE.Mesh): boolean {
  if (m.userData.isOutline || /^Mouth_/i.test(m.name)) return false;
  for (let p: THREE.Object3D | null = m; p; p = p.parent) if (/halo/i.test(p.name)) return false;
  const mats = (Array.isArray(m.material) ? m.material : [m.material]).map((x) => x.name).join(" ");
  if (PROP_NAME.test(m.name) && !/body|face|hair/i.test(m.name)) return true;
  return !BODY_NAME.test(m.name + " " + mats);
}

function resetSource(): void {
  for (const b of borrowedMouths) {
    b.mesh.removeFromParent();
    b.orig.dispose();
    b.toon.dispose();
    b.mx.dispose();
  }
  borrowedMouths = [];
  donorMouths.clear();
  donorProps = [];
  swap = null;
  idleAction = null;
  donorMixer?.stopAllAction();
  donorMixer = null;
  donorRig = null;
  donorClips = [];
  renderProps();
  if (sourceScene && sourceScene !== currentModel) {
    sourceScene.removeFromParent();
    disposeObject(sourceScene);
  }
  sourceScene = null;
  for (const m of targetMouths) m.visible = true;
  if (currentModel && targetRig) resetRig(targetRig);
  syncTargetEquip();
}

function renderProps(): void {
  const box = document.getElementById("auto-props");
  if (!box) return;
  box.innerHTML = "";
  for (const p of donorProps) {
    const lab = document.createElement("label");
    lab.className = "check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !p.off;
    cb.addEventListener("change", () => {
      p.off = !cb.checked;
      const clip = currentAction?.getClip();
      p.obj.visible = !p.off && (!clip || propVisibleInClip(p.obj, clip));
    });
    const sp = document.createElement("span");
    sp.textContent = p.obj.name;
    lab.append(cb, sp);
    box.appendChild(lab);
  }
  if (box.childElementCount) {
    const h = document.createElement("div");
    h.className = "hint";
    h.textContent = "Motion props (toggle):";
    box.prepend(h);
  }
}
/* dom */
const modelList = el("model-list");
modelList.textContent = "Loading model list…";
const crumbs = el("crumbs");
const loading = el("loading");
const loadingText = el("loading-text");
const info = el("info");
const fpsEl = el("fps");
const animSource = el<HTMLSelectElement>("anim-source");
const animSelect = el<HTMLSelectElement>("anim-select");
const btnPlay = el<HTMLButtonElement>("btn-play");
const btnStop = el<HTMLButtonElement>("btn-stop");
const btnReset = el<HTMLButtonElement>("btn-reset");
const btnFullscreen = el<HTMLButtonElement>("btn-fullscreen");
const btnExport = el<HTMLButtonElement>("btn-export");
const exportFormat = el<HTMLSelectElement>("export-format");
const exportAspect = el<HTMLSelectElement>("export-aspect");
const exportWidth = el<HTMLInputElement>("export-width");
const exportHeight = el<HTMLInputElement>("export-height");
const exportDuration = el<HTMLInputElement>("export-duration");
const exportDurationVal = el("export-duration-val");
const exportFps = el<HTMLInputElement>("export-fps");
const exportFpsVal = el("export-fps-val");
const exportProgress = el<HTMLProgressElement>("export-progress");
const exportStatus = el("export-status");
const transparentBg = el<HTMLInputElement>("transparent");
const bgFile = el<HTMLInputElement>("bg-file");
const bgClear = el<HTMLButtonElement>("bg-clear");
const bgUpload = el<HTMLButtonElement>("bg-upload");
const speed = el<HTMLInputElement>("speed");
const speedVal = el("speed-val");
const scrub = el<HTMLInputElement>("scrub");
const timeVal = el("time-val");
const loopCheck = el<HTMLInputElement>("loop");
const ambientSlider = el<HTMLInputElement>("ambient");
const ambientVal = el("ambient-val");
const keySlider = el<HTMLInputElement>("key");
const keyVal = el("key-val");
const bgColor = el<HTMLInputElement>("bg");
const gridCheck = el<HTMLInputElement>("grid");
const autoRotate = el<HTMLInputElement>("autorotate");
const sidebarEl = document.querySelector<HTMLElement>(".sidebar");
const panelEl = document.querySelector<HTMLElement>(".panel");
const mobileBackdrop = el("mobile-backdrop");
const btnModels = el<HTMLButtonElement>("btn-models");
const btnPanel = el<HTMLButtonElement>("btn-panel");
const arModeSel = el<HTMLSelectElement>("ar-mode");
const btnAr = el<HTMLButtonElement>("btn-ar");
const arStatus = el("ar-status");
const arSens = el<HTMLSelectElement>("ar-sens");
const arScaleSl = el<HTMLInputElement>("ar-scale");
const arScaleVal = el("ar-scale-val");
function closeDrawers(): void {
  sidebarEl?.classList.remove("open");
  panelEl?.classList.remove("open");
  mobileBackdrop.classList.remove("show");
}
function openDrawer(which: "models" | "controls"): void {
  const same = which === "models" ? sidebarEl?.classList.contains("open") : panelEl?.classList.contains("open");
  closeDrawers();
  if (same) return;
  (which === "models" ? sidebarEl : panelEl)?.classList.add("open");
  mobileBackdrop.classList.add("show");
}

/* build lists once the real catalog is fetched */
const search = el<HTMLInputElement>("model-search");
const sourceSearch = el<HTMLInputElement>("source-search");
const sourceBtn = el<HTMLButtonElement>("source-btn");
const sourcePop = el("source-pop");
const sourceListEl = el("source-list");
function syncSourceBtn(): void {
  sourceBtn.textContent = catalog.find((x) => x.file === animSource.value)?.name ?? "—";
}
function renderSourceList(): void {
  const f = sourceSearch.value.trim().toLowerCase();
  sourceListEl.innerHTML = "";
  for (const e of catalog) {
    if (f && !e.file.toLowerCase().includes(f)) continue;
    const d = document.createElement("div");
    d.className = "combo-item" + (e.file === animSource.value ? " active" : "");
    d.textContent = e.name;
    d.dataset.file = e.file;
    sourceListEl.appendChild(d);
  }
  if (!sourceListEl.childElementCount) sourceListEl.textContent = "No match";
}
function closeSource(): void {
  sourcePop.classList.add("hidden");
}
function openSource(): void {
  sourceSearch.value = "";
  renderSourceList();
  sourcePop.classList.remove("hidden");
  sourceSearch.focus();
  sourceListEl.querySelector(".active")?.scrollIntoView({ block: "center" });
}
function chooseSource(file: string): void {
  closeSource();
  if (file === animSource.value) return;
  animSource.value = file;
  syncSourceBtn();
  animSource.dispatchEvent(new Event("change"));
}
sourceBtn.addEventListener("click", () => (sourcePop.classList.contains("hidden") ? openSource() : closeSource()));
sourceSearch.addEventListener("input", renderSourceList);
sourceSearch.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    const first = sourceListEl.querySelector<HTMLElement>(".combo-item");
    if (first?.dataset.file) chooseSource(first.dataset.file);
  } else if (ev.key === "Escape") closeSource();
});
sourceListEl.addEventListener("click", (ev) => {
  const t = (ev.target as HTMLElement).closest<HTMLElement>(".combo-item");
  if (t?.dataset.file) chooseSource(t.dataset.file);
});
document.addEventListener("pointerdown", (ev) => {
  if (!sourcePop.classList.contains("hidden") && !(ev.target as HTMLElement).closest("#source-combo")) closeSource();
});
function buildUi(): void {
  el("model-count").textContent = String(catalog.length);
  animSource.innerHTML = "";
  for (const e of catalog) {
    const o = document.createElement("option");
    o.value = e.file;
    o.textContent = e.name;
    animSource.appendChild(o);
  }
  syncSourceBtn();

  modelList.innerHTML = "";
  for (const entry of catalog) {
    const item = document.createElement("div");
    item.className = "tree-item";
    item.dataset.file = entry.file;
    item.title = entry.file;
    const dot = document.createElement("span");
    dot.className = "dot";
    const label = document.createElement("span");
    label.textContent = entry.name;
    item.append(dot, label);
    item.addEventListener("click", () => {
      document.querySelectorAll(".tree-item.active").forEach((n) => n.classList.remove("active"));
      item.classList.add("active");
      crumbs.textContent = entry.file;
      closeDrawers();
      if (arActive) {
        void stopAr();
        return;
      }
      loadTarget(entry);
    });
    modelList.appendChild(item);
  }
}
search.addEventListener("input", () => {
  const q = search.value.trim().toLowerCase();
  modelList.querySelectorAll<HTMLElement>(".tree-item").forEach((n) => {
    n.style.display = !q || (n.dataset.file ?? "").toLowerCase().includes(q) ? "" : "none";
  });
});
void loadCatalog().then(buildUi);

function setLoading(on: boolean, text?: string): void {
  loading.classList.toggle("hidden", !on);
  if (text) loadingText.textContent = text;
}

function disposeObject(root: THREE.Object3D): void {
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    m.geometry?.dispose();
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    for (const mat of mats) {
      for (const k of Object.keys(mat)) {
        const v = (mat as unknown as Record<string, unknown>)[k];
        if (v && (v as THREE.Texture).isTexture) (v as THREE.Texture).dispose();
      }
      mat.dispose();
    }
  });
}

/* target model */
function loadTarget(entry: ModelEntry): void {
  hideEmptyState();
  setLoading(true, `Loading ${entry.name}…`);
  loader.load(
    modelUrl(entry.file),
    (gltf) => onTargetLoaded(gltf, entry.file),
    (e) => {
      if (e.total > 0)
        loadingText.textContent = `Loading ${entry.name}… ${Math.round((e.loaded / e.total) * 100)}%`;
    },
    (err) => {
      console.error(err);
      setLoading(true, `Failed: ${entry.name}`);
    },
  );
}

/* every mouth shape is present at once; the active one is the mesh whose collapse morph is ~0 */
function updateMouthVis(): void {
  if (swap) {
    for (const m of targetMouths) m.visible = false;
    return;
  }
  for (const m of targetMouths) m.visible = (m.morphTargetInfluences?.[0] ?? 0) < 0.5;
}
/* Some models (e.g. Kisaki's gloves) are authored as a morph at weight 1 that also collapses hidden skin-hand geometry to a point.
   Those collapsed triangles keep different finger weights, so animation tears them into spikes. Drop the zero-area triangles. */
function trimDegenerateMorphTriangles(root: THREE.Object3D): void {
  root.traverse((o) => {
    const mesh = o as THREE.SkinnedMesh;
    if (!mesh.isSkinnedMesh || /^Mouth_/i.test(mesh.name)) return;
    const g = mesh.geometry;
    const morph = g.morphAttributes.position?.[0];
    if (!morph || !g.index) return;
    const inf = mesh.morphTargetInfluences?.[0] ?? 0;
    if (inf <= 0.0001) return;
    const pos = g.attributes.position;
    const n = pos.count;
    const mx = new Float32Array(n), my = new Float32Array(n), mz = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      mx[i] = pos.getX(i) + morph.getX(i) * inf;
      my[i] = pos.getY(i) + morph.getY(i) * inf;
      mz[i] = pos.getZ(i) + morph.getZ(i) * inf;
    }
    const src = g.index.array;
    const keep: number[] = [];
    for (let k = 0; k < src.length; k += 3) {
      const a = src[k], b = src[k + 1], c = src[k + 2];
      const ab = (mx[a] - mx[b]) ** 2 + (my[a] - my[b]) ** 2 + (mz[a] - mz[b]) ** 2;
      const bc = (mx[b] - mx[c]) ** 2 + (my[b] - my[c]) ** 2 + (mz[b] - mz[c]) ** 2;
      const ca = (mx[c] - mx[a]) ** 2 + (my[c] - my[a]) ** 2 + (mz[c] - mz[a]) ** 2;
      if (Math.max(ab, bc, ca) > 1e-8) keep.push(a, b, c);
    }
    g.setIndex(keep);
  });
}
function onTargetLoaded(gltf: { scene: THREE.Group; animations: THREE.AnimationClip[] }, file: string): void {
  const keepSource = currentModel ? animSource.value : "";
  const keepClip = activeClips[Number(animSelect.value)]?.name ?? wantedClip;
  if (currentModel) {
    scene.remove(currentModel);
    disposeObject(currentModel);
  }
  resetSource();
  mixer?.stopAllAction();
  mixer = null;
  currentAction = null;
  idleAction = null;

  const model = gltf.scene;
  model.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh) m.frustumCulled = false;
  });
  targetMouths = [];
  model.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && /^Mouth_/i.test(o.name)) targetMouths.push(o as THREE.Mesh);
  });
  trimDegenerateMorphTriangles(model);
  scene.add(model);
  placeholder.removeFromParent();
  placeholder.geometry.dispose();
  (placeholder.material as THREE.Material).dispose();
  hideEmptyState();
  currentModel = model;
  currentFile = file;
  targetRig = captureRig(model);
  mxUniforms.modelScale.value = Math.max(0.01, targetRig.height / 1.25);
  targetEquip = [];
  model.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && isPropMesh(o as THREE.Mesh)) targetEquip.push(o as THREE.Mesh);
  });
  applyShading(model);
  setupSkirt(model);

  modelBox.setFromObject(model).getSize(modelSize);
  modelBox.getCenter(modelCenter);
  placeGrid();
  frameCamera();

  mixer = new THREE.AnimationMixer(model);
  ownClips = gltf.animations;
  clipCache.set(file, ownClips);

  wantedClip = keepClip;
  syncTargetEquip();
  if (keepSource && keepSource !== file) {
    animSource.value = keepSource;
    syncSourceBtn();
    activeClips = ownClips;
    loadClipsForFile(keepSource);
  } else {
    animSource.value = file;
    syncSourceBtn();
    activeClips = ownClips;
    populateClips();
  }
  mixer.update(0);
  updateMouthVis();
  updateInfo();
  syncExportDisabled();
  setLoading(false);
}

function placeGrid(): void {
  const span = Math.max(modelSize.x, modelSize.z, 1);
  grid.scale.setScalar((span * 2.5) / 10);
  grid.position.set(modelCenter.x, modelBox.min.y, modelCenter.z);
  grid.visible = gridCheck.checked && !transparentBg.checked;
}

function frameCamera(): void {
  const maxDim = Math.max(modelSize.y, 0.5);
  const dist = maxDim * 1.8;
  controls.target.copy(modelCenter);
  camera.position.set(modelCenter.x + dist * 0.45, modelCenter.y + modelSize.y * 0.1, modelCenter.z + dist);
  camera.near = Math.max(0.001, maxDim / 1000);
  camera.far = maxDim * 100;
  camera.updateProjectionMatrix();
  controls.update();
}

/* animation: play clips from any source model on the target skeleton */
function populateClips(): void {
  animSelect.innerHTML = "";
  if (!activeClips.length) {
    const o = document.createElement("option");
    o.textContent = "(no clips)";
    animSelect.appendChild(o);
    animSelect.disabled = true;
    btnPlay.disabled = true;
    btnStop.disabled = true;
    scrub.disabled = true;
    return;
  }
  animSelect.disabled = false;
  activeClips.forEach((c, i) => {
    const o = document.createElement("option");
    o.value = String(i);
    o.textContent = c.name || `clip_${i}`;
    animSelect.appendChild(o);
  });
  btnPlay.disabled = false;
  btnStop.disabled = false;
  scrub.disabled = false;
  const pick = wantedClip ? activeClips.findIndex((c) => c.name === wantedClip) : -1;
  const index = pick >= 0 ? pick : 0;
  animSelect.value = String(index);
  if (mixer) playClip(index);
}

function syncBorrowedMouths(): void {
  for (const b of borrowedMouths) {
    const w = b.src.morphTargetInfluences?.[0] ?? 1;
    if (b.mesh.morphTargetInfluences) b.mesh.morphTargetInfluences[0] = w;
    b.mesh.visible = w < 0.999;
  }
}

/* Reuse the target's own mouth quad and swap in the donor's mouth textures, so the mouth
   sits exactly on the target's face while following the donor's timing. */
function buildBorrowedMouths(): void {
  const quad = targetMouths[0] as THREE.SkinnedMesh | undefined;
  if (!quad || !quad.isSkinnedMesh || !donorMouths.size) return;
  for (const m of targetMouths) m.visible = false;
  const base = ((quad.userData.orig ?? quad.material) as THREE.Material);
  for (const [code, dm] of donorMouths) {
    const srcMat = dm.material as THREE.MeshStandardMaterial;
    const orig = base.clone() as THREE.MeshStandardMaterial;
    orig.map = srcMat.map ?? null;
    if (orig.color && srcMat.color) orig.color.copy(srcMat.color);
    const toon = toonOf(orig);
    const mx = createMxMaterial(orig, "eyemouth");
    const mesh = new THREE.SkinnedMesh(quad.geometry, orig);
    mesh.bind(quad.skeleton, quad.bindMatrix);
    mesh.bindMode = quad.bindMode;
    mesh.position.copy(quad.position);
    mesh.quaternion.copy(quad.quaternion);
    mesh.scale.copy(quad.scale);
    mesh.morphTargetDictionary = quad.morphTargetDictionary;
    mesh.morphTargetInfluences = [0];
    mesh.name = "borrowed_Mouth_" + code;
    mesh.renderOrder = 1;
    mesh.frustumCulled = false;
    quad.parent!.add(mesh);
    borrowedMouths.push({ mesh, src: dm, orig, toon, mx });
  }
  setLook();
}

function playIdle(): void {
  if (!mixer || !targetRig || !swap) return;
  mixer.stopAllAction();
  idleAction = null;
  const own = ownClips.find((c) => /Cafe_Idle|Normal_Idle|Formation_Idle/i.test(c.name)) ?? ownClips[0];
  if (!own) return;
  const matched = new Set(swap.entries.filter((e) => e.src).map((e) => e.t.name));
  const tracks = own.tracks.filter((t) => {
    const { nodeName, propertyName } = THREE.PropertyBinding.parseTrackName(t.name);
    return propertyName !== "morphTargetInfluences" && !matched.has(nodeName);
  });
  const clip = new THREE.AnimationClip("__idle", own.duration, tracks);
  idleAction = mixer.clipAction(clip);
  idleAction.play();
}

function playClip(index: number): void {
  const src = activeClips[index];
  if (!src) return;
  wantedClip = src.name;
  syncVariants(src);
  syncDonorProps(src);
  syncTargetEquip(src);
  if (swap) {
    if (!donorMixer) return;
    const action = donorMixer.clipAction(src);
    if (currentAction) currentAction.stop();
    action.reset();
    action.setEffectiveTimeScale(Number(speed.value));
    action.setLoop(loopCheck.checked ? THREE.LoopRepeat : THREE.LoopOnce, loopCheck.checked ? Infinity : 1);
    action.clampWhenFinished = !loopCheck.checked;
    action.play();
    currentAction = action;
    if (targetRig) resetRig(targetRig);
    playIdle();
  } else {
    if (!mixer) return;
    if (idleAction) {
      idleAction.stop();
      idleAction = null;
    }
    const action = mixer.clipAction(src);
    if (currentAction) currentAction.stop();
    action.reset();
    action.setEffectiveTimeScale(Number(speed.value));
    action.setLoop(loopCheck.checked ? THREE.LoopRepeat : THREE.LoopOnce, loopCheck.checked ? Infinity : 1);
    action.clampWhenFinished = !loopCheck.checked;
    action.play();
    currentAction = action;
  }
  syncExportDuration(src);
  resetSkirtState();
  stepMixer(0);
  btnPlay.textContent = "Pause";
  updateInfo();
}

function loadClipsForFile(file: string): void {
  if (file === currentFile) {
    resetSource();
    activeClips = ownClips;
    syncTargetEquip();
    populateClips();
    updateInfo();
    return;
  }
  setLoading(true, "Loading motion…");
  loader.load(
    modelUrl(file),
    (gltf) => {
      resetSource();
      sourceScene = gltf.scene;
      trimDegenerateMorphTriangles(sourceScene);
      donorRig = captureRig(gltf.scene);
      donorClips = gltf.animations;
      donorMixer = new THREE.AnimationMixer(gltf.scene);
      (arActive && arRig ? arRig : scene).add(gltf.scene);
      donorMouths.clear();
      donorProps = [];
      const propSet = new Set<THREE.Mesh>();
      gltf.scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh) return;
        if (/^Mouth_/i.test(m.name)) {
          donorMouths.set(m.name.replace(/^Mouth_/i, ""), m);
          return;
        }
        if (isPropMesh(m)) {
          donorProps.push({ obj: m, off: false });
          propSet.add(m);
        }
      });
      gltf.scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh && !propSet.has(m)) m.visible = false;
      });
      swap = buildSwap(targetRig!, donorRig);
      buildBorrowedMouths();
      applyShading(gltf.scene);
      for (const p of donorProps) p.obj.visible = !p.off;
      syncTargetEquip();
      renderProps();
      activeClips = donorClips;
      populateClips();
      updateInfo();
      setLoading(false);
    },
    undefined,
    (err) => {
      console.error(err);
      setLoading(true, "Motion load failed");
    },
  );
}
/* ---- skirt physics: spring-bone inertia + outward leg-capsule collision after the mixer poses the rig ---- */
interface SkirtChain {
  bones: THREE.Bone[];
  pos: THREE.Vector3[];
  vel: THREE.Vector3[];
  preQuat: THREE.Quaternion[];
  outLocal: THREE.Vector3;
  init: boolean;
  hasPre: boolean;
}
interface SkirtLeg {
  thigh: THREE.Bone;
  calf: THREE.Bone;
  foot: THREE.Bone;
}
let skirtChains: SkirtChain[] = [];
let skirtLegs: SkirtLeg[] = [];
let skirtPelvis: THREE.Bone | null = null;
const _skUpLocal = new THREE.Vector3(0, 1, 0);
const _skHead = new THREE.Vector3();
const _skTail = new THREE.Vector3();
const _skAnim = new THREE.Vector3();
const _skSample = new THREE.Vector3();
const _skClosest = new THREE.Vector3();
const _skPush = new THREE.Vector3();
const _skOut = new THREE.Vector3();
const _skUp = new THREE.Vector3();
const _skCenter = new THREE.Vector3();
const _skDir = new THREE.Vector3();
const _skTarget = new THREE.Vector3();
const _skCur = new THREE.Vector3();
const _skQ = new THREE.Quaternion();
const _skPq = new THREE.Quaternion();
const _skPpq = new THREE.Quaternion();
const _skNw = new THREE.Quaternion();
const _skPelvisQ = new THREE.Quaternion();
const _skPelvisInvQ = new THREE.Quaternion();
const _skCaps = Array.from({ length: 4 }, () => ({
  a: new THREE.Vector3(),
  b: new THREE.Vector3(),
  r: 0,
}));

function setupSkirt(model: THREE.Object3D): void {
  skirtChains = [];
  skirtLegs = [];
  skirtPelvis = null;
  model.updateWorldMatrix(true, true);
  const bones = new Map<string, THREE.Bone>();
  model.traverse((o) => {
    if ((o as THREE.Bone).isBone) bones.set(o.name, o as THREE.Bone);
  });
  const norm = (s: string) => s.toLowerCase().replace(/[\s_]+/g, "");
  const find = (name: string): THREE.Bone | undefined => {
    const target = norm(name);
    for (const [n, b] of bones) if (norm(n) === target) return b;
    return undefined;
  };
  skirtPelvis = find("Bip001 Pelvis") ?? find("Bip001") ?? null;
  for (const s of ["L", "R"]) {
    const thigh = find(`Bip001 ${s} Thigh`);
    const calf = find(`Bip001 ${s} Calf`);
    const foot = find(`Bip001 ${s} Foot`);
    if (thigh && calf && foot) skirtLegs.push({ thigh, calf, foot });
  }
  const groups = new Map<string, { i: number; b: THREE.Bone }[]>();
  for (const [name, b] of bones) {
    const m = /^(.*skirt.*?)(\d+)$/i.exec(name);
    if (!m) continue;
    if (!groups.has(m[1])) groups.set(m[1], []);
    groups.get(m[1])!.push({ i: parseInt(m[2], 10), b });
  }
  _skCenter.set(0, 0, 0);
  let count = 0;
  for (const arr of groups.values()) {
    arr.sort((a, b) => a.i - b.i);
    if (arr.length < 2) continue;
    _skHead.setFromMatrixPosition(arr[0].b.matrixWorld);
    _skCenter.add(_skHead);
    count++;
  }
  if (count > 0) _skCenter.divideScalar(count);
  if (skirtPelvis) {
    skirtPelvis.getWorldQuaternion(_skPelvisInvQ).invert();
    _skUpLocal.set(0, 1, 0).applyQuaternion(_skPelvisInvQ).normalize();
  }
  for (const arr of groups.values()) {
    arr.sort((a, b) => a.i - b.i);
    if (arr.length >= 2) {
      const bs = arr.map((x) => x.b);
      _skHead.setFromMatrixPosition(bs[1].matrixWorld);
      _skOut.subVectors(_skHead, _skCenter);
      _skOut.y = 0;
      if (_skOut.lengthSq() < 1e-8) _skOut.setFromMatrixPosition(bs[0].matrixWorld).sub(_skCenter).setY(0);
      if (_skOut.lengthSq() < 1e-8) _skOut.set(0, 0, 1);
      _skOut.normalize();
      if (skirtPelvis) _skOut.applyQuaternion(_skPelvisInvQ).normalize();
      skirtChains.push({
        bones: bs,
        pos: bs.map(() => new THREE.Vector3()),
        vel: bs.map(() => new THREE.Vector3()),
        preQuat: bs.map((b) => b.quaternion.clone()),
        outLocal: _skOut.clone(),
        init: false,
        hasPre: false,
      });
    }
  }
}

function restoreSkirtPose(): void {
  for (const c of skirtChains) {
    if (!c.hasPre) continue;
    for (let i = 0; i < c.bones.length; i++) c.bones[i].quaternion.copy(c.preQuat[i]);
    c.hasPre = false;
  }
}

function resetSkirtState(): void {
  restoreSkirtPose();
  for (const c of skirtChains) c.init = false;
}

/* The donor's hand-held prop (phone/weapon) is animated in the donor's body space. Shift it by the
   offset between the donor's and the target's nearest hand so it stays in the target's hand. */
const _hp = new THREE.Vector3();
const _hd = new THREE.Vector3();
const _ht = new THREE.Vector3();
const _off = new THREE.Vector3();
function reattachHeldProps(): void {
  if (!swap || !donorRig || !targetRig || swap.travelRatio === 1) return;
  const wb = donorRig.bones.get("Bip001_Weapon");
  if (!wb || !wb.parent || !donorProps.some((p) => p.obj.visible && /weapon/i.test(p.obj.name))) return;
  targetRig.root.updateMatrixWorld(true);
  wb.getWorldPosition(_hp);
  let best = Infinity;
  for (const n of ["Bip001_L_Hand", "Bip001_R_Hand"]) {
    const dh = donorRig.bones.get(n);
    const th = targetRig.bones.get(n);
    if (!dh || !th) continue;
    dh.getWorldPosition(_hd);
    const d = _hd.distanceToSquared(_hp);
    if (d >= best) continue;
    best = d;
    th.getWorldPosition(_ht);
    _off.copy(_ht).sub(_hd);
  }
  /* only follow the hand while the donor actually holds the prop (e.g. not while it lies on the floor in a pickup clip) */
  if (best === Infinity || best > (donorRig.height * 0.2) ** 2) return;
  wb.getWorldPosition(_hd).add(_off);
  wb.position.copy(wb.parent.worldToLocal(_hd));
  wb.updateMatrixWorld(true);
}

const SKIRT_PHYSICS = false; /* simulated skirt flew around on fast clips; use the animated skirt */
function stepMixer(dt: number): void {
  restoreSkirtPose();
  if (swap) {
    donorMixer?.update(dt);
    mixer?.update(dt);
    applySwap(swap);
    reattachHeldProps();
    syncBorrowedMouths();
  } else {
    mixer?.update(dt);
  }
  updateMouthVis();
  if (SKIRT_PHYSICS && swap) updateSkirtPhysics(currentAction?.paused ? 0 : dt);
}

function closestOnSegment(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
  const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
  const apx = p.x - a.x, apy = p.y - a.y, apz = p.z - a.z;
  const len2 = abx * abx + aby * aby + abz * abz || 1e-8;
  let t = (apx * abx + apy * aby + apz * abz) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return out.set(a.x + abx * t, a.y + aby * t, a.z + abz * t);
}

function collideSegment(
  head: THREE.Vector3,
  tip: THREE.Vector3,
  vel: THREE.Vector3,
  len: number,
  capCount: number,
): void {
  for (let pass = 0; pass < 3; pass++) {
    let bestPen = 0;
    for (const t of [0.25, 0.55, 0.8, 1]) {
      _skSample.lerpVectors(head, tip, t);
      for (let ci = 0; ci < capCount; ci++) {
        const cap = _skCaps[ci];
        closestOnSegment(_skSample, cap.a, cap.b, _skClosest);
        const r = cap.r * 1.05;
        const pen = r - _skSample.distanceTo(_skClosest);
        if (pen > bestPen) { bestPen = pen; }
      }
    }
    if (bestPen <= 0) break;
    // always push in the chain's outward+slightly-down direction (safe, no flip)
    _skPush.copy(_skOut).addScaledVector(_skUp, -0.1).normalize();
    _skTarget.copy(tip).addScaledVector(_skPush, bestPen * 1.2).sub(head);
    if (_skTarget.lengthSq() < 1e-10) break;
    _skTarget.normalize();
    // prevent flipping above waist
    const dUp = _skTarget.dot(_skUp);
    if (dUp > 0.4) _skTarget.addScaledVector(_skUp, 0.4 - dUp).normalize();
    tip.copy(head).addScaledVector(_skTarget, len);
    const vn = vel.dot(_skPush);
    if (vn < 0) vel.addScaledVector(_skPush, -vn);
  }
}

function updateSkirtPhysics(dt = 0): void {
  if (!currentModel || !skirtChains.length || !skirtLegs.length) return;
  // skip physics for gear/exo clips - their skirt was animated with exo bulk in mind
  if (currentAction && clipUsesGear(currentAction.getClip())) return;
  currentModel.updateWorldMatrix(true, true);
  if (skirtPelvis) {
    skirtPelvis.getWorldQuaternion(_skPelvisQ);
    _skUp.copy(_skUpLocal).applyQuaternion(_skPelvisQ).normalize();
  } else {
    _skPelvisQ.identity();
    _skUp.set(0, 1, 0);
  }
  let capCount = 0;
  for (let li = 0; li < skirtLegs.length && capCount + 2 <= _skCaps.length; li++) {
    const leg = skirtLegs[li];
    const c0 = _skCaps[capCount++];
    const c1 = _skCaps[capCount++];
    c0.a.setFromMatrixPosition(leg.thigh.matrixWorld);
    c0.b.setFromMatrixPosition(leg.calf.matrixWorld);
    c0.r = c0.a.distanceTo(c0.b) * 0.44;
    c1.a.copy(c0.b);
    c1.b.setFromMatrixPosition(leg.foot.matrixWorld);
    c1.r = c1.a.distanceTo(c1.b) * 0.34;
  }
  const simDt = dt > 0 && dt <= 0.1 ? dt : 0;
  const substeps = simDt > 0.02 ? 2 : 1;
  const h = simDt / substeps;
  const stiffness = 200;
  const damping = 40;
  const gravity = -0.12;

  for (const chain of skirtChains) {
    const bs = chain.bones;
    for (let i = 0; i < bs.length; i++) chain.preQuat[i].copy(bs[i].quaternion);
    chain.hasPre = true;
    const snap = !chain.init || simDt === 0;
    _skOut.copy(chain.outLocal).applyQuaternion(_skPelvisQ).normalize();
    for (let i = 0; i < bs.length; i++) {
      const parent = bs[i];
      parent.updateWorldMatrix(true, false);
      _skHead.setFromMatrixPosition(parent.matrixWorld);
      if (i + 1 < bs.length) {
        bs[i + 1].updateWorldMatrix(true, false);
        _skAnim.setFromMatrixPosition(bs[i + 1].matrixWorld);
      } else {
        bs[i - 1].updateWorldMatrix(true, false);
        _skTail.setFromMatrixPosition(bs[i - 1].matrixWorld);
        _skAnim.copy(_skHead).addScaledVector(_skDir.subVectors(_skHead, _skTail), 0.85);
      }
      _skCur.subVectors(_skAnim, _skHead);
      const len = _skCur.length();
      if (len < 1e-6) continue;

      const tip = chain.pos[i];
      const vel = chain.vel[i];
      if (snap) {
        tip.copy(_skAnim);
        vel.set(0, 0, 0);
      } else {
        for (let s = 0; s < substeps; s++) {
          const ax = (_skAnim.x - tip.x) * stiffness - vel.x * damping;
          const ay = (_skAnim.y - tip.y) * stiffness - vel.y * damping + gravity;
          const az = (_skAnim.z - tip.z) * stiffness - vel.z * damping;
          vel.x += ax * h;
          vel.y += ay * h;
          vel.z += az * h;
          tip.addScaledVector(vel, h);
          _skDir.subVectors(tip, _skHead);
          if (_skDir.lengthSq() > 1e-10) tip.copy(_skHead).addScaledVector(_skDir.normalize(), len);
        }
      }

      collideSegment(_skHead, tip, vel, len, capCount);

      _skDir.subVectors(tip, _skHead);
      if (_skDir.lengthSq() < 1e-10) continue;
      // clamp tip to max 25° from animated direction to prevent flip
      _skCur.divideScalar(len); // animated unit dir
      _skDir.normalize();       // simulated unit dir
      const cosA = Math.max(-1, Math.min(1, _skCur.dot(_skDir)));
      if (cosA < Math.cos(Math.PI * 25 / 180)) {
        // slerp back toward animated dir
        _skDir.lerpVectors(_skDir, _skCur, 1 - Math.cos(Math.PI * 25 / 180) / cosA).normalize();
        tip.copy(_skHead).addScaledVector(_skDir, len);
      }
      _skQ.setFromUnitVectors(_skCur, _skDir);
      parent.getWorldQuaternion(_skPq);
      if (parent.parent) parent.parent.getWorldQuaternion(_skPpq);
      else _skPpq.identity();
      _skNw.copy(_skQ).multiply(_skPq);
      parent.quaternion.copy(_skPpq.invert().multiply(_skNw)).normalize();
      parent.updateWorldMatrix(false, true);
    }
    chain.init = true;
  }
}

function updateInfo(): void {
  if (!currentModel) {
    info.textContent = "—";
    return;
  }
  let meshes = 0;
  let tris = 0;
  let bones = 0;
  currentModel.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh) {
      meshes++;
      const g = m.geometry;
      const c = g.index ? g.index.count : g.attributes.position?.count ?? 0;
      tris += c / 3;
    }
    if ((o as THREE.Bone).isBone) bones++;
  });
  const clip = activeClips[Number(animSelect.value)];
  info.textContent = `${meshes} meshes · ${Math.round(tris).toLocaleString()} tris · ${bones} bones · ${activeClips.length} clips · ${clip?.name ?? "—"}`;
}

/* ---- shading: standard / simple toon / Blue Archive MX ---- */
/* only the MX shader is supported; the old toon/standard selectors were removed */
const outlineOn = el<HTMLInputElement>("outline");
const outlineSlider = el<HTMLInputElement>("outline-w");
const outlineVal = el("outline-w-val");


const toonGrad = (() => {
  const t = new THREE.DataTexture(new Uint8Array([150, 205, 255]), 3, 1, THREE.RedFormat);
  t.minFilter = t.magFilter = THREE.NearestFilter;
  t.needsUpdate = true;
  return t;
})();
const FACE = /mouth|eye|brow|face|cheek|tear|blush|lash|pupil|iris|tongue|teeth|halo/i;
const outlineU = { uPx: { value: 1 }, uRes: { value: new THREE.Vector2(1, 1) } };
const outlineMat = new THREE.MeshBasicMaterial({ color: 0x1c2030, side: THREE.BackSide });
outlineMat.onBeforeCompile = (sh) => {
  sh.uniforms.uPx = outlineU.uPx;
  sh.uniforms.uRes = outlineU.uRes;
  sh.vertexShader =
    "uniform float uPx;\nuniform vec2 uRes;\n" +
    sh.vertexShader.replace(
      "#include <project_vertex>",
      "#include <project_vertex>\n" +
        "vec3 oN = objectNormal;\n" +
        "vec4 cN = projectionMatrix * vec4(normalize(normalMatrix * oN), 0.0);\n" +
        "float cl = length(cN.xy);\n" +
        "if (cl > 1e-5) gl_Position.xy += (cN.xy / cl) * (uPx * 2.0 / uRes) * gl_Position.w;",
    );
};
function setOutlinePx(): void {
  outlineU.uPx.value = Number(outlineSlider.value) * renderer.getPixelRatio();
  outlineVal.textContent = Number(outlineSlider.value).toFixed(1) + "px";
}

const toonCache = new WeakMap<THREE.Material, THREE.Material>();
function toonOf(m: THREE.Material): THREE.Material {
  let t = toonCache.get(m);
  if (t) return t;
  const s = m as THREE.MeshStandardMaterial;
  const unlit = (m as THREE.MeshBasicMaterial).isMeshBasicMaterial;
  t = unlit
    ? new THREE.MeshBasicMaterial({
        map: s.map ?? null,
        color: s.color?.clone() ?? 0xffffff,
        transparent: s.transparent,
        opacity: s.opacity,
        alphaTest: s.alphaTest,
        side: s.side,
        depthWrite: s.depthWrite,
      })
    : new THREE.MeshToonMaterial({
        map: s.map ?? null,
        color: s.color?.clone() ?? 0xffffff,
        gradientMap: toonGrad,
        transparent: s.transparent,
        opacity: s.opacity,
        alphaTest: s.alphaTest,
        side: s.side,
        depthWrite: s.depthWrite,
        vertexColors: s.vertexColors,
      });
  toonCache.set(m, t);
  return t;
}

function applyShading(root: THREE.Object3D): void {
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || m.userData.isOutline) return;
    m.userData.orig ??= m.material;
    const orig = m.userData.orig as THREE.Material | THREE.Material[];
    const first = Array.isArray(orig) ? orig[0] : orig;
    const part = classifyPart(m, first, /^Mouth_/i.test(m.name), /halo/i.test(m.name));
    m.userData.part = part;
    if (Array.isArray(orig)) {
      m.userData.toon = orig.map(toonOf);
      m.userData.mx = orig.map((x) => createMxMaterial(x, part));
    } else {
      m.userData.toon = toonOf(orig);
      m.userData.mx = createMxMaterial(orig, part);
    }
    const faceDetail = first.transparent || first.alphaTest > 0 || FACE.test((first.name ?? "") + " " + m.name);
    let ol = m.children.find((c) => c.userData.isOutline) as THREE.Mesh | undefined;
    if (!faceDetail && !ol) {
      const sk = m as THREE.SkinnedMesh;
      if (sk.isSkinnedMesh) {
        const sm = new THREE.SkinnedMesh(m.geometry, outlineMat);
        sm.bind(sk.skeleton, sk.bindMatrix);
        ol = sm;
      } else ol = new THREE.Mesh(m.geometry, outlineMat);
      ol.userData.isOutline = true;
      ol.userData.stdMat = outlineMat;
      ol.userData.mxMat = createMxOutlineMaterial(m, first, part);
      ol.frustumCulled = false;
      m.add(ol);
    }
    if (ol) ol.userData.faceDetail = faceDetail;
  });
  setLook();
}

function setLook(): void {
  renderer.toneMapping = THREE.NoToneMapping;
  const showLine = outlineOn.checked;
  for (const root of [currentModel, sourceScene]) {
    if (!root) continue;
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      if (m.userData.isOutline) {
        m.visible = showLine && !m.userData.faceDetail;
        m.material = m.userData.mxMat as THREE.Material;
        return;
      }
      if (!m.userData.orig) return;
      m.material = m.userData.mx as THREE.Material | THREE.Material[];
      if (/skirt/i.test(m.name)) {
        (Array.isArray(m.material) ? m.material : [m.material]).forEach((mat) => {
          mat.side = THREE.DoubleSide;
        });
      }
    });
  }
  for (const b of borrowedMouths) b.mesh.material = b.mx;
}

/* MX live tuning */
const mxState = { ...MX_DEFAULTS };
function applyMxState(): void {
  setMxLight(mxState.azimuth, mxState.elevation);
  mxUniforms.shadowThreshold.value = mxState.shadowThreshold;
  mxUniforms.lightSharpness.value = mxState.lightSharpness;
  mxUniforms.rimStrength.value = mxState.rimStrength;
  mxUniforms.hairSpec.value = mxState.hairSpec;
  mxUniforms.outlineScale.value = mxState.outlineScale;
  mxUniforms.dither.value = mxState.dither;
  mxUniforms.grayBrightness.value = mxState.grayBrightness;
}
const mxBind: [string, string, keyof typeof mxState][] = [
  ["mx-az", "mx-az-val", "azimuth"],
  ["mx-el", "mx-el-val", "elevation"],
  ["mx-thresh", "mx-thresh-val", "shadowThreshold"],
  ["mx-rim", "mx-rim-val", "rimStrength"],
  ["mx-spec", "mx-spec-val", "hairSpec"],
  ["mx-outline", "mx-outline-val", "outlineScale"],
  ["mx-dither", "mx-dither-val", "dither"],
];
for (const [id, valId, key] of mxBind) {
  const inp = document.getElementById(id) as HTMLInputElement | null;
  if (!inp) continue;
  const out = document.getElementById(valId);
  const sync = (): void => {
    mxState[key] = Number(inp.value);
    if (out) out.textContent = key === "elevation" || key === "azimuth" ? inp.value + "°" : Number(inp.value).toFixed(2);
    applyMxState();
  };
  inp.addEventListener("input", sync);
  sync();
}
applyMxState();
outlineOn.addEventListener("change", setLook);
outlineSlider.addEventListener("input", setOutlinePx);
/* models ship two body variants (A = normal, B = worn under the exoskeleton); the game toggles them per clip */
/* the game hides gear by scaling it to 0, so a clip only "uses" gear if that scale is above 0 */
function clipUsesGear(clip: THREE.AnimationClip): boolean {
  return clip.tracks.some((t) => /machine.*\.scale$/i.test(t.name) && t.values.some((v) => Math.abs(v) > 0.01));
}
/* donor props only show when the clip actually drives their bones (the game hides gear by scaling it to 0) */
const GEAR_HIDDEN_SCALE = 0.05;
function propVisibleInClip(obj: THREE.Object3D, clip: THREE.AnimationClip, root: THREE.Object3D | null = sourceScene): boolean {
  const names = new Set<string>();
  for (let o: THREE.Object3D | null = obj; o && o !== root; o = o.parent) names.add(o.name);
  const sk = obj as THREE.SkinnedMesh;
  if (sk.isSkinnedMesh) for (const b of sk.skeleton.bones) names.add(b.name);
  const tr = clip.tracks.filter((t) => names.has(THREE.PropertyBinding.parseTrackName(t.name).nodeName));
  if (!tr.length) return !/^cafe/i.test(clip.name);
  const sc = tr.filter((t) => /\.scale$/.test(t.name));
  return !(sc.length && sc.every((t) => t.values.every((v) => Math.abs(v) < GEAR_HIDDEN_SCALE)));
}

function syncDonorProps(clip: THREE.AnimationClip): void {
  for (const p of donorProps) p.obj.visible = !p.off && propVisibleInClip(p.obj, clip);
  /* props (car etc.) travel unscaled in donor space, so the target's hips must travel 1:1 to stay on them */
  if (swap) swap.travelRatio = donorProps.some((p) => p.obj.visible && /car|vehicle|bike|scooter/i.test(p.obj.name)) ? 1 : undefined;
}

function syncExportDuration(clip: THREE.AnimationClip | undefined): void {
  if (!clip || !(clip.duration > 0)) return;
  const secs = Math.round((clip.duration / Math.max(0.05, Number(speed.value))) * 10) / 10;
  exportDuration.step = "0.1";
  exportDuration.min = "0.5";
  exportDuration.max = String(Math.max(10, Math.ceil(secs)));
  exportDuration.value = String(Math.max(0.5, secs));
  exportDurationVal.textContent = Number(exportDuration.value).toFixed(1) + "s";
}

function syncVariants(clip: THREE.AnimationClip): void {
  if (!currentModel) return;
  const gear = clipUsesGear(clip);
  currentModel.traverse((o) => {
    if (!(o as THREE.Mesh).isMesh) return;
    if (/_A_Body/i.test(o.name)) o.visible = !gear;
    else if (/_B_Body/i.test(o.name)) o.visible = gear;
  });
}

/* the target's own props are hidden while another model's animation drives it */
function syncTargetEquip(clip: THREE.AnimationClip | undefined = currentAction?.getClip()): void {
  for (const o of targetEquip) o.visible = !swap && (!clip || propVisibleInClip(o, clip, currentModel));
}

/* ui wiring */
animSource.addEventListener("change", () => loadClipsForFile(animSource.value));
animSelect.addEventListener("change", () => {
  wantedClip = activeClips[Number(animSelect.value)]?.name ?? "";
  playClip(Number(animSelect.value));
  updateInfo();
});
btnPlay.addEventListener("click", () => {
  if (!currentAction) return;
  currentAction.paused = !currentAction.paused;
  btnPlay.textContent = currentAction.paused ? "Play" : "Pause";
});
btnStop.addEventListener("click", () => {
  if (!currentAction) return;
  currentAction.reset();
  currentAction.paused = true;
  btnPlay.textContent = "Play";
  scrub.value = "0";
  timeVal.textContent = "0.00s";
  stepMixer(0);
});

let scrubDragging = false;
scrub.addEventListener("pointerdown", () => (scrubDragging = true));
window.addEventListener("pointerup", () => (scrubDragging = false));
scrub.addEventListener("input", () => {
  if (!currentAction) return;
  currentAction.time = Number(scrub.value) * currentAction.getClip().duration;
  stepMixer(0);
  timeVal.textContent = `${currentAction.time.toFixed(2)}s`;
});
speed.addEventListener("input", () => {
  const v = Number(speed.value);
  speedVal.textContent = `${v.toFixed(2)}×`;
  if (currentAction) {
    currentAction.setEffectiveTimeScale(v);
    syncExportDuration(currentAction.getClip());
  }
});
loopCheck.addEventListener("change", () => {
  if (!currentAction) return;
  currentAction.setLoop(loopCheck.checked ? THREE.LoopRepeat : THREE.LoopOnce, loopCheck.checked ? Infinity : 1);
  currentAction.clampWhenFinished = !loopCheck.checked;
});
ambientSlider.addEventListener("input", () => {
  ambient.intensity = Number(ambientSlider.value);
  ambientVal.textContent = ambient.intensity.toFixed(2);
});
keySlider.addEventListener("input", () => {
  keyLight.intensity = Number(keySlider.value);
  keyVal.textContent = keyLight.intensity.toFixed(2);
});
let bgTex: THREE.Texture | null = null;
function applyBackground(): void {
  const transparent = transparentBg.checked;
  if (transparent) {
    scene.background = null;
    renderer.setClearColor(0x000000, 0);
  } else if (bgTex) {
    scene.background = bgTex;
    renderer.setClearAlpha(1);
  } else {
    scene.background = new THREE.Color(bgColor.value);
    renderer.setClearAlpha(1);
  }
  grid.visible = gridCheck.checked && !transparent;
  bgClear.disabled = !bgTex;
}
bgUpload.addEventListener("click", () => bgFile.click());
bgColor.addEventListener("input", () => {
  bgFile.value = "";
  bgTex?.dispose();
  bgTex = null;
  applyBackground();
});
gridCheck.addEventListener("change", applyBackground);
transparentBg.addEventListener("change", applyBackground);
bgFile.addEventListener("change", () => {
  const f = bgFile.files?.[0];
  if (!f) return;
  const url = URL.createObjectURL(f);
  new THREE.TextureLoader().load(url, (tex) => {
    tex.colorSpace = THREE.SRGBColorSpace;
    bgTex?.dispose();
    bgTex = tex;
    transparentBg.checked = false;
    applyBackground();
    URL.revokeObjectURL(url);
  });
});
bgClear.addEventListener("click", () => {
  bgFile.value = "";
  bgTex?.dispose();
  bgTex = null;
  applyBackground();
});
applyBackground();

/* ---- AR: WebXR/ARCore when available, marker tracking as fallback ---- */
type ArKind = "webxr" | "marker" | "slam";
let arActive: ArKind | null = null;
let arSource: any = null;
let arContext: any = null;
let arMarkerRoot: THREE.Group | null = null;
let arAnchor: THREE.Group | null = null;
let arReticle: THREE.Mesh | null = null;
let arSession: any = null;
let arHitTestSource: any = null;
let arPlaced = false;
let arStopping = false;
let arOriginal: { parent: THREE.Object3D; pos: THREE.Vector3; quat: THREE.Quaternion; scale: THREE.Vector3 } | null = null;
let arProjectionBase: THREE.Matrix4 | null = null;
let arRig: THREE.Group | null = null;
let arCanvasW = 0;
let arCanvasH = 0;

async function hasWebXr(): Promise<boolean> {
  const xr = (navigator as any).xr;
  if (!xr) return false;
  try {
    return Boolean(await xr.isSessionSupported("immersive-ar"));
  } catch {
    return false;
  }
}

async function refreshArStatus(): Promise<void> {
  const ok = await hasWebXr();
  if (arActive) return;
  arStatus.textContent = ok
    ? "ARCore/WebXR available. Auto uses it; marker is still available."
    : "No ARCore/WebXR here — Auto uses marker mode. Print the Hiro marker below.";
}

function arBaseScale(): number {
  return (0.9 / Math.max(modelSize.y, 0.1)) * Number(arScaleSl.value);
}

arScaleSl.addEventListener("input", () => {
  arScaleVal.textContent = Number(arScaleSl.value).toFixed(2).replace(/0$/, "") + "x";
  if (arActive && arRig) arRig.scale.setScalar(arBaseScale());
});

function takeModelForAr(): void {
  if (!currentModel) throw new Error("Load a model first");
  arOriginal = {
    parent: currentModel.parent ?? scene,
    pos: currentModel.position.clone(),
    quat: currentModel.quaternion.clone(),
    scale: currentModel.scale.clone(),
  };
  currentModel.position.set(0, 0, 0);
  currentModel.quaternion.identity();
  currentModel.scale.set(1, 1, 1);
  /* model and donor (with its props) share one group, so they scale/move/rotate together */
  const rig = new THREE.Group();
  rig.add(currentModel);
  if (sourceScene) {
    sourceScene.position.set(0, 0, 0);
    sourceScene.quaternion.identity();
    sourceScene.scale.set(1, 1, 1);
    sourceScene.visible = true;
    rig.add(sourceScene);
  }
  rig.scale.setScalar(arBaseScale());
  arRig = rig;
  scene.background = null;
  renderer.setClearColor(0x000000, 0);
  grid.visible = false;
  controls.enabled = false;
}

function restoreArModel(): void {
  if (sourceScene) {
    scene.add(sourceScene);
    sourceScene.position.set(0, 0, 0);
    sourceScene.quaternion.identity();
    sourceScene.scale.set(1, 1, 1);
  }
  arRig?.removeFromParent();
  arRig = null;
  if (currentModel && arOriginal) {
    arOriginal.parent.add(currentModel);
    currentModel.position.copy(arOriginal.pos);
    currentModel.quaternion.copy(arOriginal.quat);
    currentModel.scale.copy(arOriginal.scale);
  }
  arOriginal = null;
  if (sourceScene) sourceScene.visible = true;
  controls.enabled = true;
  applyBackground();
  if (currentModel) frameCamera();
}

async function startMarkerAr(): Promise<void> {
  if (!currentModel) throw new Error("Load a model first");
  takeModelForAr();
  const mod: any = await import("@ar-js-org/ar.js/three.js/build/ar-threex.mjs");
  const cfg = arSens.value === "high"
    ? { w: 1280, h: 960, cw: 960, ch: 720, rate: 60 }
    : arSens.value === "low"
      ? { w: 640, h: 480, cw: 640, ch: 480, rate: 30 }
      : { w: 960, h: 720, cw: 800, ch: 600, rate: 60 };
  const source = new mod.ArToolkitSource({ sourceType: "webcam", sourceWidth: cfg.w, sourceHeight: cfg.h, displayWidth: cfg.w, displayHeight: cfg.h });
  arSource = source;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Camera timeout")), 15000);
    try {
      source.init(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    } catch (e) {
      clearTimeout(timer);
      reject(e);
    }
  });
  const video = source.domElement as HTMLVideoElement;
  for (let i = 0; i < 80 && !(video.videoWidth && video.videoHeight && video.readyState >= 2); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  video.style.position = "absolute";
  video.style.inset = "0";
  video.style.width = "100%";
  video.style.height = "100%";
  video.style.objectFit = "cover";
  video.style.zIndex = "0";
  viewport.prepend(video);

  const vw = video.videoWidth || cfg.w;
  const vh = video.videoHeight || cfg.h;
  const scale = Math.min(cfg.cw / vw, cfg.ch / vh);
  const detW = Math.max(320, Math.round(vw * scale));
  const detH = Math.max(240, Math.round(vh * scale));
  const track = (video.srcObject as MediaStream | null)?.getVideoTracks()[0];
  if (track) {
    const caps = (track.getCapabilities?.() ?? {}) as any;
    const advanced: any[] = [];
    for (const key of ["focusMode", "exposureMode", "whiteBalanceMode"]) {
      if (Array.isArray(caps[key]) && caps[key].includes("continuous")) advanced.push({ [key]: "continuous" });
    }
    if (advanced.length) void track.applyConstraints({ advanced } as any).catch(() => {});
  }
  /* camera_para.dat is 640x480; ar.js rescales fx/fy independently, which stretches non-4:3 (portrait) video. Rebuild with uniform focal for the real size. */
  let paraUrl = `${import.meta.env.BASE_URL}ar/camera_para.dat`;
  try {
    const buf = await (await fetch(paraUrl)).arrayBuffer();
    if (buf.byteLength >= 136) {
      const dv = new DataView(buf);
      const f = (dv.getFloat64(8, false) / dv.getInt32(0, false)) * Math.max(detW, detH);
      dv.setInt32(0, detW, false);
      dv.setInt32(4, detH, false);
      dv.setFloat64(8, f, false);
      dv.setFloat64(16, 0, false);
      dv.setFloat64(24, detW / 2, false);
      dv.setFloat64(32, 0, false);
      dv.setFloat64(40, 0, false);
      dv.setFloat64(48, f, false);
      dv.setFloat64(56, detH / 2, false);
      if (buf.byteLength >= 168) {
        /* v5 dist block: k1,k2,p1,p2 (kept), fx,fy,cx,cy,s */
        dv.setFloat64(136, f, false);
        dv.setFloat64(144, f, false);
        dv.setFloat64(152, detW / 2, false);
        dv.setFloat64(160, detH / 2, false);
      }
      paraUrl = URL.createObjectURL(new Blob([buf]));
    }
  } catch {
    /* keep stock params */
  }
  const context = new mod.ArToolkitContext({
    cameraParametersUrl: paraUrl,
    detectionMode: "mono",
    maxDetectionRate: cfg.rate,
    canvasWidth: detW,
    canvasHeight: detH,
  });
  arContext = context;
  await new Promise<void>((resolve) => context.init(() => resolve()));
  arProjectionBase = context.getProjectionMatrix().clone();
  arCanvasW = detW;
  arCanvasH = detH;
  applyArProjection();
  renderer.setSize(detW, detH, false);
  renderer.domElement.classList.add("ar-marker-canvas");
  layoutArMedia();
  camera.position.set(0, 0, 0);
  camera.quaternion.identity();
  camera.updateMatrixWorld();

  const root = new THREE.Group();
  root.matrixAutoUpdate = false;
  root.visible = false;
  scene.add(root);
  arMarkerRoot = root;
  new mod.ArMarkerControls(context, root, {
    type: "pattern",
    patternUrl: `${import.meta.env.BASE_URL}ar/patt.hiro`,
    size: 1,
    minConfidence: arSens.value === "high" ? 0.45 : arSens.value === "low" ? 0.65 : 0.55,
  });
  root.add(arRig!);
  arActive = "marker";
  syncExportDisabled();
  arStatus.textContent = "Marker mode: point the camera at the Hiro marker.";
  btnAr.textContent = "Stop AR";
  document.body.classList.add("ar-active");
}

/* ---- markerless SLAM through the 8th Wall engine binary (iOS has no WebXR) ---- */
const isIos = (): boolean => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
let xr8Promise: Promise<any> | null = null;
let slamCanvas: HTMLCanvasElement | null = null;
let slamTap: ((ev: PointerEvent) => void) | null = null;

function loadXr8(): Promise<any> {
  if (xr8Promise) return xr8Promise;
  xr8Promise = new Promise((resolve, reject) => {
    if ((window as any).XR8) return resolve((window as any).XR8);
    const timer = setTimeout(() => {
      xr8Promise = null;
      reject(new Error("8th Wall engine failed to load (is /xr8/xr.js served?)"));
    }, 20000);
    window.addEventListener(
      "xrloaded",
      () => {
        clearTimeout(timer);
        resolve((window as any).XR8);
      },
      { once: true },
    );
    const s = document.createElement("script");
    s.src = `${import.meta.env.BASE_URL}xr8/xr.js`;
    s.async = true;
    s.setAttribute("data-preload-chunks", "slam");
    s.onerror = () => {
      clearTimeout(timer);
      xr8Promise = null;
      reject(new Error("Could not load /xr8/xr.js"));
    };
    document.head.appendChild(s);
  });
  return xr8Promise;
}
/* warm the engine in the background so Start AR is instant */
let slamW = 0;
let slamH = 0;
setTimeout(() => void loadXr8().catch(() => {}), 1200);

async function startSlamAr(): Promise<void> {
  if (!currentModel) throw new Error("Load a model first");
  const XR8 = await loadXr8();
  takeModelForAr();
  const cam = document.createElement("canvas");
  cam.style.cssText = "position:absolute;inset:0;width:100%;height:100%;z-index:0;object-fit:cover";
  slamW = slamH = 0;
  viewport.prepend(cam);
  slamCanvas = cam;
  const canvas = renderer.domElement;
  canvas.classList.add("ar-marker-canvas");
  canvas.style.objectFit = "cover";
  layoutSlam();

  const anchor = new THREE.Group();
  anchor.visible = false;
  scene.add(anchor);
  arAnchor = anchor;
  anchor.add(arRig!);
  arPlaced = false;

  slamTap = (ev: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    const x = (ev.clientX - rect.left) / rect.width;
    const y = (ev.clientY - rect.top) / rect.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    let pos: THREE.Vector3 | null = null;
    try {
      const hits = XR8.XrController.hitTest(x, y, ["ESTIMATED_SURFACE", "DETECTED_SURFACE", "FEATURE_POINT"]);
      if (hits && hits.length) pos = new THREE.Vector3(hits[0].position.x, hits[0].position.y, hits[0].position.z);
    } catch (e) {
      console.warn("hitTest failed", e);
    }
    if (!pos) {
      /* fallback: ray through the tap onto the floor plane (the session origin sits 1.5 units above it) */
      const ray = new THREE.Raycaster();
      ray.setFromCamera(new THREE.Vector2(x * 2 - 1, -(y * 2 - 1)), camera);
      const hit = ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
      if (hit) pos = hit;
    }
    if (pos) {
      anchor.position.copy(pos);
      anchor.visible = true;
      arPlaced = true;
      arStatus.textContent = "Placed. Tap another spot to move it.";
    } else {
      arStatus.textContent = "Aim the camera at the floor or a table, then tap.";
    }
  };
  canvas.addEventListener("pointerup", slamTap);

  XR8.XrController.configure({ disableWorldTracking: false });
  XR8.clearCameraPipelineModules?.();
  XR8.addCameraPipelineModules([
    XR8.GlTextureRenderer.pipelineModule(),
    XR8.XrController.pipelineModule(),
    {
      name: "ba-slam",
      onStart: () => {
        camera.position.set(0, 1.5, 0);
        camera.quaternion.identity();
        camera.updateMatrixWorld();
        XR8.XrController.updateCameraProjectionMatrix({ origin: camera.position, facing: camera.quaternion });
      },
      onUpdate: ({ processCpuResult }: any) => {
        /* keep our overlay the same pixel size as 8th Wall's feed canvas so both crop identically (no stretching) */
        if (cam.width && cam.height && (cam.width !== slamW || cam.height !== slamH)) {
          slamW = cam.width;
          slamH = cam.height;
          renderer.setSize(slamW, slamH, false);
          renderer.getDrawingBufferSize(outlineU.uRes.value);
          setOutlinePx();
        }
        const r = processCpuResult?.reality;
        if (!r) return;
        camera.projectionMatrix.fromArray(r.intrinsics);
        camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
        camera.position.set(r.position.x, r.position.y, r.position.z);
        camera.quaternion.set(r.rotation.x, r.rotation.y, r.rotation.z, r.rotation.w);
        camera.updateMatrixWorld(true);
      },
      onCameraStatusChange: ({ status, video }: any) => {
        if (status === "hasVideo" && video) console.log("[XR8] video", video.videoWidth, video.videoHeight, "canvas", cam.width, cam.height);
      },
      onException: (e: unknown) => console.error("8th Wall:", e),
    },
  ]);
  arActive = "slam";
  syncExportDisabled();
  document.body.classList.add("ar-active");
  btnAr.textContent = "Stop AR";
  arStatus.textContent = "Move the phone slowly, then tap a surface to place the model.";
  XR8.run({ canvas: cam, allowedDevices: XR8.XrConfig.device().ANY });
}

/* show the whole camera view (no crop/zoom): a centred box with the sensor's 4:3 aspect, fitted inside the viewport */
function layoutSlam(): void {
  if (!slamCanvas) return;
  const w = viewport.clientWidth;
  const h = viewport.clientHeight;
  if (!w || !h) return;
  const a = h >= w ? 3 / 4 : 4 / 3;
  const bw = w / h > a ? h * a : w;
  const bh = w / h > a ? h : w / a;
  /* XR8 does not size the canvas itself: give it the real backing resolution (CSS size x DPR) */
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const pw = Math.round(bw * dpr);
  const ph = Math.round(bh * dpr);
  if (slamCanvas.width !== pw || slamCanvas.height !== ph) {
    slamCanvas.width = pw;
    slamCanvas.height = ph;
  }
  for (const c of [slamCanvas, renderer.domElement]) {
    c.style.position = "absolute";
    c.style.inset = "auto";
    c.style.left = (w - bw) / 2 + "px";
    c.style.top = (h - bh) / 2 + "px";
    c.style.width = bw + "px";
    c.style.height = bh + "px";
  }
}

function stopSlam(): void {
  const XR8 = (window as any).XR8;
  try {
    XR8?.stop?.();
    XR8?.clearCameraPipelineModules?.();
  } catch {
    /* ignore */
  }
  if (slamTap) renderer.domElement.removeEventListener("pointerup", slamTap);
  slamTap = null;
  slamCanvas?.remove();
  slamCanvas = null;
  const c = renderer.domElement;
  c.style.width = c.style.height = c.style.left = c.style.top = c.style.objectFit = c.style.inset = "";
  slamW = slamH = 0;
  c.classList.remove("ar-marker-canvas");
}

async function startWebXr(): Promise<void> {
  if (!currentModel) throw new Error("Load a model first");
  takeModelForAr();
  const xr = (navigator as any).xr;
  const session = await xr.requestSession("immersive-ar", {
    requiredFeatures: ["hit-test"],
    optionalFeatures: ["dom-overlay"],
    domOverlay: { root: document.body },
  });
  arSession = session;
  session.addEventListener("end", () => {
    arSession = null;
    if (arActive === "webxr") void stopAr();
  });
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType("local-floor");
  await renderer.xr.setSession(session);
  const viewer = await session.requestReferenceSpace("viewer");
  arHitTestSource = await session.requestHitTestSource({ space: viewer });

  const anchor = new THREE.Group();
  anchor.visible = false;
  scene.add(anchor);
  arAnchor = anchor;
  anchor.add(arRig!);

  const reticle = new THREE.Mesh(
    new THREE.RingGeometry(0.08, 0.11, 32).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0x58a6ff, side: THREE.DoubleSide }),
  );
  reticle.matrixAutoUpdate = false;
  reticle.visible = false;
  scene.add(reticle);
  arReticle = reticle;
  arPlaced = false;

  session.addEventListener("select", () => {
    if (arReticle && arReticle.visible && arAnchor) {
      arAnchor.position.setFromMatrixPosition(arReticle.matrix);
      arAnchor.quaternion.setFromRotationMatrix(arReticle.matrix);
      arAnchor.visible = true;
      arPlaced = true;
      arStatus.textContent = "Placed. Walk around to view the model.";
    }
  });

  arActive = "webxr";
  syncExportDisabled();
  arStatus.textContent = "Move the phone to find a surface, then tap to place.";
  btnAr.textContent = "Stop AR";
  document.body.classList.add("ar-active");
}

function applyArProjection(): void {
  if (!arProjectionBase) return;
  camera.projectionMatrix.copy(arProjectionBase);
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
}

function layoutArMedia(): void {
  if (!arCanvasW || !arCanvasH) return;
  const w = viewport.clientWidth;
  const h = viewport.clientHeight;
  if (!w || !h) return;
  const a = arCanvasW / arCanvasH;
  const cw = w / h > a ? w : h * a;
  const ch = w / h > a ? w / a : h;
  const left = (w - cw) / 2;
  const top = (h - ch) / 2;
  const canvas = renderer.domElement;
  canvas.style.position = "absolute";
  canvas.style.width = cw + "px";
  canvas.style.height = ch + "px";
  canvas.style.left = left + "px";
  canvas.style.top = top + "px";
  const video = arSource?.domElement as HTMLVideoElement | undefined;
  if (video) {
    video.style.width = cw + "px";
    video.style.height = ch + "px";
    video.style.left = left + "px";
    video.style.top = top + "px";
    video.style.objectFit = "cover";
  }
}

function resetArMedia(): void {
  const canvas = renderer.domElement;
  canvas.style.position = "";
  canvas.style.width = "";
  canvas.style.height = "";
  canvas.style.left = "";
  canvas.style.top = "";
}

function updateArFrame(): void {
  if (arActive === "marker" && arContext && arSource?.ready !== false) {
    arContext.update(arSource.domElement);
  }
  if (arActive === "webxr" && arHitTestSource && arReticle && !arPlaced) {
    const frame = (renderer.xr as any).getFrame?.();
    const refSpace = (renderer.xr as any).getReferenceSpace?.();
    if (frame && refSpace) {
      const hits = frame.getHitTestResults(arHitTestSource);
      if (hits.length) {
        const pose = hits[0].getPose(refSpace);
        if (pose) {
          arReticle.visible = true;
          arReticle.matrix.fromArray(pose.transform.matrix);
        }
      } else {
        arReticle.visible = false;
      }
    }
  }
}

async function stopAr(): Promise<void> {
  if (arStopping) return;
  arStopping = true;
  const kind = arActive;
  arActive = null;
  try {
    if (kind === "slam") stopSlam();
    if (kind === "webxr" && arSession) {
      try {
        await arSession.end();
      } catch {
        /* already ended */
      }
      arSession = null;
    }
    if (arSource) {
      try {
        const v = arSource.domElement as HTMLVideoElement;
        v.pause();
        (v.srcObject as MediaStream | null)?.getTracks().forEach((t) => t.stop());
        v.remove();
      } catch {
        /* ignore */
      }
      arSource = null;
    }
    if (arContext) {
      try {
        arContext.dispose?.();
      } catch {
        /* ignore */
      }
      arContext = null;
    }
    if (arMarkerRoot) {
      scene.remove(arMarkerRoot);
      arMarkerRoot = null;
    }
    if (arAnchor) {
      scene.remove(arAnchor);
      arAnchor = null;
    }
    if (arReticle) {
      scene.remove(arReticle);
      arReticle = null;
    }
    arHitTestSource = null;
    arPlaced = false;
    arProjectionBase = null;
    arCanvasW = 0;
    arCanvasH = 0;
    renderer.domElement.classList.remove("ar-marker-canvas");
    resetArMedia();
    renderer.xr.enabled = false;
    restoreArModel();
    resize();
    btnAr.textContent = "Start AR";
    document.body.classList.remove("ar-active");
    syncExportDisabled();
  } finally {
    arStopping = false;
    await refreshArStatus();
  }
}

/* while AR runs, picking a different mode turns Stop into Restart */
function arNeedsRestart(): boolean {
  return !!arActive && arModeSel.value !== "off" && arModeSel.value !== arActive;
}
function syncArButton(): void {
  if (arActive) btnAr.textContent = arNeedsRestart() ? "Restart AR" : "Stop AR";
}
arModeSel.addEventListener("change", syncArButton);

btnAr.addEventListener("click", async () => {
  closeDrawers();
  /* iOS only grants motion sensors inside the tap itself, so ask before any await */
  if (arModeSel.value === "slam" || (arModeSel.value === "auto" && isIos())) {
    const dm: any = (window as any).DeviceMotionEvent;
    if (dm && typeof dm.requestPermission === "function") void dm.requestPermission().catch(() => {});
  }
  if (arActive) {
    const restart = arNeedsRestart();
    await stopAr();
    if (!restart) return;
  }
  if (!currentModel) {
    arStatus.textContent = "Load a model first.";
    return;
  }
  btnAr.disabled = true;
  try {
    let mode = arModeSel.value;
    if (mode === "off") {
      arStatus.textContent = "AR is off.";
      return;
    }
    if (mode === "auto") mode = (await hasWebXr()) ? "webxr" : "slam";
    if (mode === "webxr" && !(await hasWebXr())) {
      arStatus.textContent = "ARCore/WebXR unavailable — falling back to marker.";
      mode = "marker";
    }
    if (mode === "slam") {
      try {
        await loadXr8();
      } catch {
        arStatus.textContent = "SLAM engine unavailable, using marker.";
        mode = "marker";
      }
    }
    if (mode === "marker") await startMarkerAr();
    else if (mode === "slam") await startSlamAr();
    else await startWebXr();
  } catch (e) {
    console.error(e);
    await stopAr();
    arStatus.textContent = "AR failed: " + ((e as Error).message || String(e) || "unknown error");
    openDrawer("controls");
  } finally {
    btnAr.disabled = false;
  }
});
arModeSel.addEventListener("change", () => void refreshArStatus());
void refreshArStatus();

autoRotate.addEventListener("change", () => {
  controls.autoRotate = autoRotate.checked;
  controls.autoRotateSpeed = 1.5;
});
btnReset.addEventListener("click", () => currentModel && frameCamera());
btnFullscreen.addEventListener("click", () => {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void viewport.requestFullscreen().catch(() => undefined);
});
btnModels.addEventListener("click", () => openDrawer("models"));
btnPanel.addEventListener("click", () => openDrawer("controls"));
mobileBackdrop.addEventListener("click", closeDrawers);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeDrawers();
});
window.matchMedia("(max-width: 900px)").addEventListener("change", closeDrawers);

/* export */
function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---- animated export: GIF / APNG / MP4 ---- */
function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

let capturing = false;

/* Export aspect presets: [width, height]. "auto" keeps the current screen aspect. */
const ASPECT_PRESETS: Record<string, [number, number]> = {
  "9:16": [720, 1280],
  "16:9": [1280, 720],
  "1:1": [960, 960],
  "4:5": [864, 1080],
  "3:4": [810, 1080],
  "4:3": [1080, 810],
};

function autoExportSize(): [number, number] {
  const src = renderer.domElement;
  const sw = Math.max(2, src.width || viewport.clientWidth || 720);
  const sh = Math.max(2, src.height || viewport.clientHeight || 1280);
  const scale = Math.min(1, 1280 / Math.max(sw, sh));
  return [Math.max(2, Math.round(sw * scale)), Math.max(2, Math.round(sh * scale))];
}

/* Fill the px inputs when a preset is picked from the dropdown. */
function syncAspectInputs(): void {
  const choice = exportAspect.value;
  const size = choice === "auto" ? autoExportSize() : ASPECT_PRESETS[choice];
  if (!size) return;
  exportWidth.value = String(size[0]);
  exportHeight.value = String(size[1]);
}

/* Typing a custom width/height switches the dropdown to "Custom". */
function markAspectCustom(): void {
  if (exportAspect.value !== "custom") exportAspect.value = "custom";
}
/* Only digits are allowed in the size inputs (no "e", signs or decimals). */
function onSizeInput(input: HTMLInputElement): void {
  const cleaned = input.value.replace(/[^\d]/g, "").slice(0, 4);
  if (input.value !== cleaned) input.value = cleaned;
  markAspectCustom();
}
exportAspect.addEventListener("change", syncAspectInputs);
exportWidth.addEventListener("input", () => onSizeInput(exportWidth));
exportHeight.addEventListener("input", () => onSizeInput(exportHeight));

/* ---- interactive export crop frame ---- */
const cropFrame = el<HTMLDivElement>("crop-frame");
const cropBox = el<HTMLDivElement>("crop-box");
const cropBadge = el<HTMLSpanElement>("crop-badge");
const cropGuide = el<HTMLInputElement>("crop-guide");
const cropHandles = Array.from(document.querySelectorAll<HTMLElement>("#crop-box .crop-handle"));

/* Framing state: the crop rectangle is centered at (cx, cy) and sized as a fraction
   (fill) of the largest rectangle of the export ratio that fits in the viewport. */
let cropCx = 0.5;
let cropCy = 0.5;
let cropFill = 1;

function exportRatio(): number {
  const w = Math.max(1, Number(exportWidth.value) || 1);
  const h = Math.max(1, Number(exportHeight.value) || 1);
  return w / h;
}

function fitRect(cw: number, ch: number, ratio: number): { x: number; y: number; w: number; h: number } {
  let w: number;
  let h: number;
  if (cw / ch > ratio) {
    h = ch;
    w = h * ratio;
  } else {
    w = cw;
    h = w / ratio;
  }
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

function cropRect(cw: number, ch: number, ratio: number): { x: number; y: number; w: number; h: number } {
  const fit = fitRect(cw, ch, ratio);
  const w = Math.max(1, fit.w * cropFill);
  const h = Math.max(1, fit.h * cropFill);
  const x = Math.min(Math.max(cropCx * cw - w / 2, 0), Math.max(0, cw - w));
  const y = Math.min(Math.max(cropCy * ch - h / 2, 0), Math.max(0, ch - h));
  return { x, y, w, h };
}

let cropSignature = "";
function renderCropOverlay(): void {
  const show = !!currentModel && !arActive && cropGuide.checked;
  const cw = viewport.clientWidth;
  const ch = viewport.clientHeight;
  const sig = `${show}|${cw}|${ch}|${exportWidth.value}|${exportHeight.value}|${cropCx}|${cropCy}|${cropFill}`;
  if (sig === cropSignature) return;
  cropSignature = sig;
  cropFrame.hidden = !show;
  if (!show || !cw || !ch) return;
  const r = cropRect(cw, ch, exportRatio());
  cropBox.style.left = `${r.x}px`;
  cropBox.style.top = `${r.y}px`;
  cropBox.style.width = `${r.w}px`;
  cropBox.style.height = `${r.h}px`;
  const srcSize = renderer.domElement;
  const cr = cropRect(srcSize.width || cw, srcSize.height || ch, exportRatio());
  cropBadge.textContent = `${Math.round(cr.w)} × ${Math.round(cr.h)}`;
}

type CropDrag =
  | { mode: "move"; startX: number; startY: number; startCx: number; startCy: number }
  | {
      mode: "resize";
      edge: string;
      anchorX: number;
      anchorY: number;
      centerX: number;
      centerY: number;
      ratio: number;
    };
let cropDrag: CropDrag | null = null;

function pointInViewport(e: PointerEvent): { x: number; y: number } {
  const r = viewport.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

cropBox.addEventListener("pointerdown", (e) => {
  if (!currentModel || arActive || e.button !== 0) return;
  if ((e.target as HTMLElement).classList.contains("crop-handle")) return;
  const p = pointInViewport(e);
  cropDrag = { mode: "move", startX: p.x, startY: p.y, startCx: cropCx, startCy: cropCy };
  cropBox.classList.add("dragging");
  cropBox.setPointerCapture(e.pointerId);
  e.preventDefault();
  e.stopPropagation();
});

for (const handle of cropHandles) {
  handle.addEventListener("pointerdown", (e) => {
    if (!currentModel || arActive || e.button !== 0) return;
    const edge = handle.dataset.edge ?? "se";
    const box = cropBox.getBoundingClientRect();
    const vr = viewport.getBoundingClientRect();
    cropDrag = {
      mode: "resize",
      edge,
      anchorX: (edge.includes("w") ? box.right : box.left) - vr.left,
      anchorY: (edge.includes("n") ? box.bottom : box.top) - vr.top,
      centerX: (box.left + box.right) / 2 - vr.left,
      centerY: (box.top + box.bottom) / 2 - vr.top,
      ratio: exportRatio(),
    };
    handle.classList.add("dragging");
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
    e.stopPropagation();
  });
}

/* Drag the grip to move; drag an edge/corner to resize (ratio stays locked). */
window.addEventListener("pointermove", (e) => {
  if (!cropDrag) return;
  const cw = viewport.clientWidth;
  const ch = viewport.clientHeight;
  if (!cw || !ch) return;
  const p = pointInViewport(e);
  if (cropDrag.mode === "move") {
    cropCx = cropDrag.startCx + (p.x - cropDrag.startX) / cw;
    cropCy = cropDrag.startCy + (p.y - cropDrag.startY) / ch;
    const r = cropRect(cw, ch, exportRatio());
    cropCx = (r.x + r.w / 2) / cw;
    cropCy = (r.y + r.h / 2) / ch;
  } else {
    const { edge, anchorX, anchorY, centerX, centerY, ratio } = cropDrag;
    const east = edge.includes("e");
    const west = edge.includes("w");
    const south = edge.includes("s");
    const north = edge.includes("n");
    const hasX = east || west;
    const hasY = north || south;
    /* Edges pin only one axis; the other one grows around the box center. */
    const availX = Math.max(1, east ? cw - anchorX : west ? anchorX : Math.min(centerX, cw - centerX));
    const availY = Math.max(1, south ? ch - anchorY : north ? anchorY : Math.min(centerY, ch - centerY));
    const maxW = Math.max(1, Math.min(availX, availY * ratio));
    const minW = Math.min(48, maxW);
    let w: number;
    if (hasX && hasY) w = Math.max(Math.abs(p.x - anchorX), Math.abs(p.y - anchorY) * ratio);
    else if (hasX) w = Math.abs(p.x - anchorX);
    else w = Math.abs(p.y - anchorY) * ratio;
    w = Math.min(Math.max(w, minW), maxW);
    const h = w / ratio;
    const x = east ? anchorX : west ? anchorX - w : centerX - w / 2;
    const y = south ? anchorY : north ? anchorY - h : centerY - h / 2;
    const fit = fitRect(cw, ch, ratio);
    cropFill = Math.min(1, w / fit.w);
    cropCx = (x + w / 2) / cw;
    cropCy = (y + h / 2) / ch;
  }
  renderCropOverlay();
  e.preventDefault();
});

function endCropDrag(): void {
  if (!cropDrag) return;
  cropDrag = null;
  cropBox.classList.remove("dragging");
  for (const h of cropHandles) h.classList.remove("dragging");
}
window.addEventListener("pointerup", endCropDrag);
window.addEventListener("pointercancel", endCropDrag);

async function captureFrames(seconds: number, fps: number, onProgress: (p: number) => void): Promise<{ frames: ImageData[]; w: number; h: number }> {
  const src = renderer.domElement;
  const sw = src.width;
  const sh = src.height;
  /* The px inputs are the source of truth; presets just fill them in. */
  let w = Math.round(Number(exportWidth.value));
  let h = Math.round(Number(exportHeight.value));
  if (!Number.isFinite(w) || w < 2 || !Number.isFinite(h) || h < 2) {
    [w, h] = autoExportSize();
  }
  w = Math.min(4096, Math.max(2, w));
  h = Math.min(4096, Math.max(2, h));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("2D canvas unavailable");
  const frames: ImageData[] = [];
  const total = Math.max(1, Math.round(seconds * fps));
  const step = 1 / fps;
  if (currentAction?.paused) {
    currentAction.paused = false;
    btnPlay.textContent = "Pause";
  }
  /* Advance the animation deterministically (fixed step per captured frame) instead of
     sampling wall-clock time. On slow devices the render+readback takes longer than 1/fps,
     so real-time sampling made the captured clip span MORE than `seconds` of animation,
     which then played back too fast ("tua nhanh"). */
  capturing = true;
  clock.getDelta(); /* drop elapsed wall time so playback resumes cleanly afterwards */
  try {
    for (let i = 0; i < total; i++) {
      stepMixer(step);
      renderer.render(scene, camera);
      ctx.clearRect(0, 0, w, h);
      /* Crop the region selected by the on-screen frame; the 3D view is never stretched. */
      const cr = cropRect(sw, sh, w / h);
      ctx.drawImage(src, cr.x, cr.y, cr.w, cr.h, 0, 0, w, h);
      frames.push(ctx.getImageData(0, 0, w, h));
      onProgress(((i + 1) / total) * 80);
      /* yield occasionally so the UI repaints and the tab isn't frozen */
      if ((i & 3) === 0) await wait(0);
    }
  } finally {
    capturing = false;
    clock.getDelta();
  }
  return { frames, w, h };
}

function encodeGif(frames: ImageData[], w: number, h: number, fps: number): Blob {
  const gif = GIFEncoder();
  let acc = 0;
  for (const f of frames) {
    acc += 1000 / fps;
    const cs = Math.max(1, Math.round(acc / 10));
    acc -= cs * 10;
    const delay = cs * 10;
    const rgba = f.data;
    const pal = quantize(rgba, 255);
    const idx = applyPalette(rgba, pal);
    const palette = [[0, 0, 0], ...pal];
    for (let p = 0; p < idx.length; p++) idx[p] = rgba[p * 4 + 3] < 16 ? 0 : idx[p] + 1;
    gif.writeFrame(idx, w, h, { palette, delay, transparent: true, transparentIndex: 0, dispose: 2 });
  }
  gif.finish();
  return new Blob([gif.bytes() as BlobPart], { type: "image/gif" });
}

function encodeApng(frames: ImageData[], w: number, h: number, fps: number): Blob {
  const bufs = frames.map((f) => f.data.buffer as ArrayBuffer);
  const delays = frames.map(() => Math.round(1000 / fps));
  return new Blob([UPNG.encode(bufs, w, h, 0, delays)], { type: "image/apng" });
}

async function encodeMp4(frames: ImageData[], w: number, h: number, fps: number): Promise<Blob> {
  if (typeof VideoEncoder === "undefined") throw new Error("MP4 export needs WebCodecs (Chrome/Edge).");
  const W = w - (w % 2);
  const H = h - (h % 2);
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d");
  const tmp = document.createElement("canvas");
  tmp.width = W;
  tmp.height = H;
  const tctx = tmp.getContext("2d");
  if (!ctx || !tctx) throw new Error("2D canvas unavailable");
  const codecs: { webcodec: string; mux: "avc" | "vp9" | "av1" }[] = [
    { webcodec: "avc1.42001f", mux: "avc" },
    { webcodec: "vp09.00.10.08", mux: "vp9" },
    { webcodec: "av01.0.04M.08", mux: "av1" },
  ];
  let lastErr: unknown = null;
  for (const cdc of codecs) {
    const config: VideoEncoderConfig = {
      codec: cdc.webcodec,
      width: W,
      height: H,
      bitrate: Math.max(2_000_000, W * H * 4),
      framerate: fps,
    };
    const support = await VideoEncoder.isConfigSupported(config).catch(() => null);
    if (!support?.supported) continue;
    try {
      const target = new ArrayBufferTarget();
      const muxer = new Muxer({ target, video: { codec: cdc.mux, width: W, height: H }, fastStart: "in-memory" });
      let encError: Error | null = null;
      const enc = new VideoEncoder({
        output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
        error: (e) => (encError = e as Error),
      });
      enc.configure(config);
      for (let i = 0; i < frames.length; i++) {
        tctx.putImageData(frames[i], 0, 0);
        ctx.fillStyle = bgColor.value;
        ctx.fillRect(0, 0, W, H);
        ctx.drawImage(tmp, 0, 0, W, H);
        const vf = new VideoFrame(c, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
        enc.encode(vf, { keyFrame: i % fps === 0 });
        vf.close();
      }
      await enc.flush();
      enc.close();
      if (encError) throw encError;
      muxer.finalize();
      return new Blob([target.buffer], { type: "video/mp4" });
    } catch (e) {
      lastErr = e;
      console.warn("MP4 codec failed:", cdc.webcodec, e);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("No MP4 codec supported by this browser");
}

let exporting = false;

function syncExportDisabled(): void {
  btnExport.disabled = exporting || !currentModel || !!arActive;
}

btnExport.addEventListener("click", async () => {
  if (exporting) return;
  exporting = true;
  btnExport.disabled = true;
  const label = btnExport.textContent;
  btnExport.textContent = "Exporting…";
  exportProgress.classList.remove("hidden");
  exportProgress.value = 0;
  exportStatus.textContent = "Capturing…";
  try {
    const fps = Number(exportFps.value);
    const secs = Number(exportDuration.value);
    const { frames, w, h } = await captureFrames(secs, fps, (p) => {
      exportProgress.value = p;
      exportStatus.textContent = "Capturing… " + Math.round(p) + "%";
    });
    exportStatus.textContent = "Encoding…";
    exportProgress.value = 85;
    const fmt = exportFormat.value;
    let blob: Blob;
    let ext: string;
    if (fmt === "gif") {
      blob = encodeGif(frames, w, h, fps);
      ext = "gif";
    } else if (fmt === "apng") {
      blob = encodeApng(frames, w, h, fps);
      ext = "apng";
    } else {
      blob = await encodeMp4(frames, w, h, fps);
      ext = "mp4";
    }
    download(blob, `ba-motion-swapper_${w}x${h}.${ext}`);
    exportProgress.value = 100;
    exportStatus.textContent = "Done";
  } catch (e) {
    console.error(e);
    exportStatus.textContent = "Export failed: " + (e as Error).message;
    alert("Export failed: " + (e as Error).message);
  } finally {
    btnExport.textContent = label;
    exporting = false;
    syncExportDisabled();
    setTimeout(() => {
      exportProgress.classList.add("hidden");
      exportStatus.textContent = "";
    }, 2500);
  }
});
exportDuration.addEventListener("input", () => {
  exportDurationVal.textContent = Number(exportDuration.value).toFixed(1) + "s";
});
exportFps.addEventListener("input", () => {
  exportFpsVal.textContent = exportFps.value;
});

/* resize (covers orientation / layout changes) */
function resize(): void {
  const w = viewport.clientWidth;
  const h = viewport.clientHeight;
  if (!w || !h) return;
  if (arActive === "marker" && arCanvasW && arCanvasH) {
    renderer.setSize(arCanvasW, arCanvasH, false);
    layoutArMedia();
  } else if (arActive === "slam") {
    layoutSlam();
    if (slamW && slamH) renderer.setSize(slamW, slamH, false);
  } else renderer.setSize(w, h, false);
  renderer.getDrawingBufferSize(outlineU.uRes.value);
  setOutlinePx();
  if (!arActive) {
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  if (exportAspect.value === "auto") syncAspectInputs();
}
new ResizeObserver(resize).observe(viewport);
window.addEventListener("orientationchange", () => setTimeout(resize, 100));
resize();

/* loop */
/* WASD fly: W/S forward/back, A/D strafe, Space/E up, Shift/Q down */
const wasdKeys = new Set<string>();
const _mvF = new THREE.Vector3();
const _mvR = new THREE.Vector3();
const _mvD = new THREE.Vector3();
window.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement | null;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && (t as HTMLInputElement).type !== "range") return;
  if (t?.isContentEditable) return;
  const k = e.key.toLowerCase();
  if (k === "shift" || (k.length === 1 && "wasdqe ".includes(k))) {
    wasdKeys.add(k);
    if (k === " ") e.preventDefault(); /* no page scroll / no button click */
  }
});
window.addEventListener("keyup", (e) => {
  if (e.key === " " && wasdKeys.has(" ")) e.preventDefault();
  wasdKeys.delete(e.key.toLowerCase());
});
window.addEventListener("blur", () => wasdKeys.clear());
function moveCameraWasd(dt: number): void {
  if (!wasdKeys.size) return;
  camera.getWorldDirection(_mvF);
  _mvF.normalize();
  _mvR.crossVectors(_mvF, camera.up);
  if (_mvR.lengthSq() < 1e-6) _mvR.set(1, 0, 0);
  _mvR.normalize();
  _mvD.set(0, 0, 0);
  if (wasdKeys.has("w")) _mvD.add(_mvF);
  if (wasdKeys.has("s")) _mvD.sub(_mvF);
  if (wasdKeys.has("d")) _mvD.add(_mvR);
  if (wasdKeys.has("a")) _mvD.sub(_mvR);
  if (wasdKeys.has("e") || wasdKeys.has(" ")) _mvD.y += 1;
  if (wasdKeys.has("q") || wasdKeys.has("shift")) _mvD.y -= 1;
  if (_mvD.lengthSq() === 0) return;
  const dist = camera.position.distanceTo(controls.target);
  const speed = Math.max(0.5, dist) * 1.0;
  _mvD.normalize().multiplyScalar(speed * dt);
  camera.position.add(_mvD);
  controls.target.add(_mvD);
}

const clock = new THREE.Clock();
let acc = 0;
let frames = 0;
function animate(): void {
  const dt = clock.getDelta();
  /* While exporting, the capture loop drives the mixer with a fixed step and renders
     each frame itself. Skipping here prevents double-advancing the animation. */
  if (capturing) return;
  stepMixer(dt);
  if (!arActive) {
    moveCameraWasd(dt);
    controls.update();
  }
  updateArFrame();
  if (currentAction && !scrubDragging) {
    const d = currentAction.getClip().duration;
    scrub.value = String(d > 0 ? currentAction.time / d : 0);
    timeVal.textContent = `${currentAction.time.toFixed(2)}s`;
  }
  acc += dt;
  frames++;
  if (acc >= 0.5) {
    fpsEl.textContent = `${Math.round(frames / acc)} fps`;
    acc = 0;
    frames = 0;
  }
  renderer.render(scene, camera);
  renderCropOverlay();
}
renderer.setAnimationLoop(animate);
