import * as THREE from "three";

export interface BoneRest {
  p: THREE.Vector3;
  q: THREE.Quaternion;
  s: THREE.Vector3;
  wp: THREE.Vector3;
  wq: THREE.Quaternion;
  w: THREE.Matrix4;
  pw: THREE.Matrix4;
}

export interface Rig {
  root: THREE.Object3D;
  bones: Map<string, THREE.Bone>;
  rest: Map<string, BoneRest>;
  head: THREE.Bone | null;
  hips: THREE.Bone | null;
  height: number;
  /* bones that actually deform a chunk of the mesh; some rigs animate "eye_L" as a control that barely skins anything */
  heavy: Set<string>;
}

export interface SwapEntry {
  t: THREE.Bone;
  src: THREE.Bone | null;
  tr: BoneRest;
  sr?: BoneRest;
  delta?: THREE.Quaternion;
  basis?: THREE.Matrix3;
  hips?: boolean;
  eye?: boolean;
  /* donor bone is only a control (barely skins its own mesh), so keep the target bone at rest instead of copying it */
  hold?: boolean;
  /* un-driven cloth/hair root attached to a driven bone: hangs down under gravity instead of rigidly following big tilts */
  hang?: { parentRest: THREE.Quaternion };
}

const HANG = /hair|skirt|coat|ribbon|cape|scarf|tail|string/i;
const _twist = new THREE.Quaternion();
const _dq = new THREE.Quaternion();
const _sw = new THREE.Quaternion();
const _want = new THREE.Quaternion();
const _fol = new THREE.Quaternion();
const smooth = (a: number, b: number, x: number) => {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

export interface Swap {
  target: Rig;
  donor: Rig;
  ratio: number;
  /* hips travel multiplier; 1 when donor props (car, weapon...) move 1:1 and the target must stay attached */
  travelRatio?: number;
  entries: SwapEntry[];
}

const EYE = /^(?:bip001)?(?:eye[lr][12]?|boneeyed[lr](?:01|02)?)$/;
const norm = (n: string) => n.toLowerCase().replace(/[^a-z0-9]/g, "");

export function captureRig(root: THREE.Object3D): Rig {
  root.updateMatrixWorld(true);
  const bones = new Map<string, THREE.Bone>();
  const rest = new Map<string, BoneRest>();
  const weight = new Map<string, number>();
  const geoms = new Set<string>();
  root.traverse((o) => {
    const sk = o as THREE.SkinnedMesh;
    if (sk.isSkinnedMesh && !geoms.has(sk.geometry.uuid)) {
      geoms.add(sk.geometry.uuid);
      const si = sk.geometry.attributes.skinIndex;
      const sw = sk.geometry.attributes.skinWeight;
      const list = sk.skeleton?.bones;
      if (si && sw && list) {
        for (let i = 0; i < si.count; i++) {
          for (let k = 0; k < 4; k++) {
            const w = sw.getComponent(i, k);
            if (w <= 0) continue;
            const n = list[si.getComponent(i, k)]?.name;
            if (n && w > (weight.get(n) ?? 0)) weight.set(n, w);
          }
        }
      }
    }
    const b = o as THREE.Bone;
    if (!b.isBone || bones.has(b.name)) return;
    bones.set(b.name, b);
    rest.set(b.name, {
      p: b.position.clone(),
      q: b.quaternion.clone(),
      s: b.scale.clone(),
      wp: b.getWorldPosition(new THREE.Vector3()),
      wq: b.getWorldQuaternion(new THREE.Quaternion()),
      w: b.matrixWorld.clone(),
      pw: b.parent ? b.parent.matrixWorld.clone() : new THREE.Matrix4(),
    });
  });
  const head = bones.get("Bip001_Head") ?? null;
  const feet = ["Bip001_L_Foot", "Bip001_R_Foot"].map((n) => bones.get(n)).filter(Boolean) as THREE.Bone[];
  const floor = feet.length ? Math.min(...feet.map((f) => rest.get(f.name)!.wp.y)) : 0;
  const height = head ? Math.max(0.01, rest.get(head.name)!.wp.y - floor) : 1;
  const heavy = new Set<string>();
  for (const [n, w] of weight) if (w > 0.5) heavy.add(n);
  return { root, bones, rest, head, hips: bones.get("Bip001_Pelvis") ?? null, height, heavy };
}

export function resetRig(rig: Rig): void {
  for (const [name, r] of rig.rest) {
    const b = rig.bones.get(name)!;
    b.position.copy(r.p);
    b.quaternion.copy(r.q);
    b.scale.copy(r.s);
  }
  rig.root.updateMatrixWorld(true);
}

function isUnder(o: THREE.Object3D, anc: THREE.Object3D): boolean {
  for (let a = o.parent; a; a = a.parent) if (a === anc) return true;
  return false;
}

/* Maps an offset expressed in the donor's parent space into the target's parent space,
   using a shared reference bone (hips or head) and a scale. */
function positionBasis(tr: BoneRest, sr: BoneRest, tRef: THREE.Matrix4, sRef: THREE.Matrix4, s: THREE.Vector3): THREE.Matrix3 {
  const m = tr.pw.clone().invert()
    .multiply(tRef)
    .multiply(new THREE.Matrix4().makeScale(s.x, s.y, s.z))
    .multiply(sRef.clone().invert())
    .multiply(sr.pw);
  return new THREE.Matrix3().setFromMatrix4(m);
}

function eyeSize(rig: Rig, side: "l" | "r"): { size: THREE.Vector3; n: number } | null {
  if (!rig.head) return null;
  const inv = rig.rest.get(rig.head.name)!.w.clone().invert();
  const box = new THREE.Box3();
  let n = 0;
  for (const [name, b] of rig.bones) {
    const nn = norm(name);
    if (!EYE.test(nn) || !new RegExp("eyed?" + side).test(nn)) continue;
    box.expandByPoint(rig.rest.get(b.name)!.wp.clone().applyMatrix4(inv));
    n++;
  }
  return box.isEmpty() ? null : { size: box.getSize(new THREE.Vector3()), n };
}

export function buildSwap(target: Rig, donor: Rig): Swap {
  const ratio = target.height / donor.height;
  const tHips = target.hips ? target.rest.get(target.hips.name)! : null;
  const sHips = donor.hips ? donor.rest.get(donor.hips.name)! : null;
  const tHead = target.head ? target.rest.get(target.head.name)! : null;
  const sHead = donor.head ? donor.rest.get(donor.head.name)! : null;
  /* Eye/lid offsets are scaled per axis by the eye-bone bounding boxes, but only when both rigs have the full
     eye bone set. A donor with fewer eye bones (e.g. Mari) gives a degenerate box that inflated lid travel 3-4x
     and left eyes half open, so those pairs use one uniform scale instead. */
  const uni = THREE.MathUtils.clamp(ratio, 0.5, 2);
  const eyeScale: Record<"l" | "r", THREE.Vector3> = {
    l: new THREE.Vector3(uni, uni, uni),
    r: new THREE.Vector3(uni, uni, uni),
  };
  for (const side of ["l", "r"] as const) {
    const a = eyeSize(target, side);
    const b = eyeSize(donor, side);
    if (!a || !b || a.n !== b.n || a.n < 6) continue;
    for (const k of ["x", "y", "z"] as const) {
      eyeScale[side][k] = b.size[k] > 1e-5 ? THREE.MathUtils.clamp(a.size[k] / b.size[k], 0.25, 4) : 1;
    }
  }

  const entries: SwapEntry[] = [];
  target.root.traverse((o) => {
    const b = o as THREE.Bone;
    if (!b.isBone || target.bones.get(b.name) !== b) return;
    const tr = target.rest.get(b.name)!;
    const src = donor.bones.get(o.name) ?? null;
    if (!src) {
      const pr = b.parent && donor.bones.has(b.parent.name) ? target.rest.get(b.parent.name) : undefined;
      entries.push({ t: b, src: null, tr, hang: pr && HANG.test(b.name) ? { parentRest: pr.wq } : undefined });
      return;
    }
    const sr = donor.rest.get(src.name)!;
    const e: SwapEntry = { t: b, src, tr, sr, delta: sr.wq.clone().invert().multiply(tr.wq) };
    if (b === target.hips && sHips) {
      e.hips = true;
    } else if (tHead && sHead && EYE.test(norm(b.name))) {
      /* Some rigs (Hoshino) animate "eye_L"/"eye_R" as control bones that barely deform the eye mesh — the visible
         eye is skinned to "Xtra_eye". Copying those control tracks onto a rig whose eye mesh really is weighted to
         eye_L drags the lashes down the face on blink frames, so pin the target bone instead. */
      if (!donor.heavy.has(src.name)) {
        e.hold = true;
      } else {
        const side = /eyed?l/.test(norm(b.name)) ? "l" : "r";
        e.basis = positionBasis(tr, sr, tHead.w, sHead.w, eyeScale[side]);
        e.eye = true;
      }
    } else if (tHips && sHips && isUnder(b, target.hips!) && isUnder(src, donor.hips!)) {
      e.basis = positionBasis(tr, sr, tHips.w, sHips.w, new THREE.Vector3(ratio, ratio, ratio));
    }
    entries.push(e);
  });
  return { target, donor, ratio, entries };
}

const EYE_DOWN_MAX = 0.045;
const EYE_UP_MAX = 0.05;
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m = new THREE.Matrix4();

/* All math runs in each rig's own root-local frame, so it stays correct when both rigs sit under a
   scaled/rotated parent (the AR group). Rest data was captured with identity roots. */
export function applySwap(swap: Swap): void {
  const { donor, target, entries, ratio } = swap;
  donor.root.updateMatrixWorld(true);
  target.root.updateMatrixWorld(true);
  const dInv = donor.root.matrixWorld.clone().invert();
  const tInv = target.root.matrixWorld.clone().invert();
  const dRootQ = donor.root.getWorldQuaternion(new THREE.Quaternion());
  const dRootQInv = dRootQ.clone().invert();
  const tRootQInv = target.root.getWorldQuaternion(new THREE.Quaternion()).invert();
  const wq = new Map<THREE.Object3D, THREE.Quaternion>();
  for (const e of entries) {
    const t = e.t;
    let parentWQ = wq.get(t.parent!);
    if (!parentWQ) {
      parentWQ = tRootQInv.clone().multiply(t.parent!.getWorldQuaternion(new THREE.Quaternion()));
      wq.set(t.parent!, parentWQ);
    }
    if (e.hold) {
      t.position.copy(e.tr.p);
      t.quaternion.copy(e.tr.q);
      t.scale.copy(e.tr.s);
      wq.set(t, parentWQ.clone().multiply(t.quaternion));
      continue;
    }
    if (!e.src || !e.delta) {
      const follow = _fol.copy(parentWQ).multiply(t.quaternion);
      if (e.hang) {
        /* split the parent's tilt into yaw (kept) and swing (pitch/roll, mostly cancelled) */
        _dq.copy(parentWQ).multiply(_sw.copy(e.hang.parentRest).invert());
        _twist.set(0, _dq.y, 0, _dq.w);
        const tl = _twist.length();
        if (tl > 1e-6) _twist.set(0, _dq.y / tl, 0, _dq.w / tl);
        else _twist.identity();
        _sw.copy(_twist).invert().multiply(_dq);
        const swingDeg = 2 * Math.acos(Math.min(1, Math.abs(_sw.w))) * (180 / Math.PI);
        const k = smooth(25, 70, swingDeg) * 0.85;
        if (k > 0) {
          _want.copy(_twist).multiply(e.tr.wq);
          if (_want.dot(follow) < 0) _want.set(-_want.x, -_want.y, -_want.z, -_want.w);
          const w = follow.clone().slerp(_want, k);
          t.quaternion.copy(_dq.copy(parentWQ).invert().multiply(w));
          wq.set(t, w);
          continue;
        }
      }
      wq.set(t, follow.clone());
      continue;
    }
    const w = dRootQInv.clone().multiply(e.src.getWorldQuaternion(new THREE.Quaternion())).multiply(e.delta);
    wq.set(t, w);
    t.quaternion.copy(_q.copy(parentWQ).invert().multiply(w));

    if (e.hips) {
      e.src.getWorldPosition(_v).applyMatrix4(dInv);
      const srcPos = _w.copy(_v);
      _v.sub(e.sr!.wp).multiplyScalar(swap.travelRatio ?? ratio).add(e.tr.wp);
      if (swap.travelRatio === 1) {
        /* riding a prop (car): sit exactly where the donor sits horizontally, ignore rest-pose x/z offsets */
        _v.x = srcPos.x;
        _v.z = srcPos.z;
      }
      /* target-root-local -> t.parent local */
      _m.copy(tInv).multiply(t.parent!.matrixWorld).invert();
      t.position.copy(_v.applyMatrix4(_m));
    } else if (e.basis) {
      t.position.copy(_v.copy(e.src.position).sub(e.sr!.p).applyMatrix3(e.basis)).add(e.tr.p);
      if (e.eye) {
        /* a closed eye slides down the face by ~0.03-0.045; some clips (Hoshino's cafe ones) go 0.09+ (and spike far past
           that on blink frames), which lands the eyes on other models' cheeks, so limit the travel along the face's up axis */
        t.position.x = e.tr.p.x + THREE.MathUtils.clamp(t.position.x - e.tr.p.x, -EYE_DOWN_MAX, EYE_UP_MAX);
      }
    } else {
      t.position.copy(e.tr.p);
    }

    for (const k of ["x", "y", "z"] as const) {
      t.scale[k] = e.tr.s[k] * (Math.abs(e.sr!.s[k]) > 1e-6 ? e.src.scale[k] / e.sr!.s[k] : 1);
    }
  }
}
