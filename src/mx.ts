import * as THREE from "three";

/* Source/approach: kotonbu/ba-motion-swap mx-shaders.js (reimplemented here).
   Anime cel shader modelled on Blue Archive's MX_C-* material set.
   Six roles (body / face / hair / eye+mouth / eyebrow / halo) share one shader,
   switched by uPartMode, plus a distance-adaptive ink outline pass. */

export type MxPart = "body" | "face" | "hair" | "eyemouth" | "eyebrow" | "halo";

export const MX_DEFAULTS = {
  azimuth: 32,
  elevation: 48,
  shadowThreshold: 0.38,
  lightSharpness: 0.03,
  rimStrength: 0.55,
  rimArea: 8,
  hairSpec: 0.18,
  outlineScale: 1,
  dither: 0,
  grayBrightness: 1,
};

const srgb = (r: number, g: number, b: number) => new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);

export const mxUniforms = {
  lightDir: { value: new THREE.Vector3(0.42, 0.74, 0.52).normalize() },
  lightColor: { value: new THREE.Color(1, 1, 1) },
  tint: { value: srgb(1, 0.992, 0.965) },
  bodyShadow: { value: srgb(0.849, 0.765, 0.693) },
  faceShadow: { value: srgb(0.91, 0.72, 0.7) },
  hairShadow: { value: srgb(0.84, 0.74, 0.73) },
  shadowThreshold: { value: MX_DEFAULTS.shadowThreshold },
  lightSharpness: { value: MX_DEFAULTS.lightSharpness },
  rimArea: { value: MX_DEFAULTS.rimArea },
  rimStrength: { value: MX_DEFAULTS.rimStrength },
  rimColor: { value: srgb(0.88, 0.92, 1.0) },
  hairSpec: { value: MX_DEFAULTS.hairSpec },
  grayBrightness: { value: MX_DEFAULTS.grayBrightness },
  dither: { value: MX_DEFAULTS.dither },
  outlineScale: { value: MX_DEFAULTS.outlineScale },
  modelScale: { value: 1 },
};

export function setMxLight(azimuthDeg: number, elevationDeg: number): void {
  const az = THREE.MathUtils.degToRad(azimuthDeg);
  const el = THREE.MathUtils.degToRad(elevationDeg);
  const c = Math.cos(el);
  mxUniforms.lightDir.value.set(Math.sin(az) * c, Math.sin(el), Math.cos(az) * c).normalize();
}

const WHITE = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
WHITE.colorSpace = THREE.SRGBColorSpace;
WHITE.needsUpdate = true;

export function classifyPart(mesh: THREE.Mesh, mat: THREE.Material | undefined, isMouth = false, isHalo = false): MxPart {
  const tag = mesh.name + " " + (mat?.name ?? "");
  if (isHalo || /halo/i.test(tag)) return "halo";
  if (/eyebrow|brow/i.test(tag)) return "eyebrow";
  if (isMouth || /eyemouth|eye_mouth|(^|_)eye($|_|\d)/i.test(tag)) return "eyemouth";
  if (/face/i.test(tag)) return "face";
  if (/hair/i.test(tag)) return "hair";
  return "body";
}

const VERT = `
#include <common>
#include <morphtarget_pars_vertex>
#include <skinning_pars_vertex>

uniform float uZCorrection;
uniform float uModelScale;

varying vec2 vUv;
varying vec3 vN;
varying vec3 vW;
varying vec3 vV;
varying vec4 vScreen;

void main() {
  vUv = uv;

  #include <beginnormal_vertex>
  #include <morphnormal_vertex>
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <defaultnormal_vertex>

  #include <begin_vertex>
  #include <morphtarget_vertex>
  #include <skinning_vertex>
  #include <project_vertex>

  vec4 wp = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
    wp = instanceMatrix * wp;
  #endif
  wp = modelMatrix * wp;
  vW = wp.xyz;

  vec3 nv = normalize(transformedNormal);
  vN = normalize(vec3(dot(viewMatrix[0].xyz, nv), dot(viewMatrix[1].xyz, nv), dot(viewMatrix[2].xyz, nv)));
  vV = cameraPosition - vW;

  /* lift front-facing eyebrows a hair above the bangs */
  if (uZCorrection > 0.0) {
    float front = smoothstep(-0.05, 0.25, dot(vN, normalize(vV)));
    vec4 pulled = projectionMatrix * vec4(mvPosition.xyz + vec3(0.0, 0.0, uZCorrection * max(uModelScale, 0.01) * front), 1.0);
    gl_Position.z = pulled.z / pulled.w * gl_Position.w;
  }
  vScreen = gl_Position;
}
`;

const DITHER = `
  if (uDitherThreshold > 0.001) {
    float rnd = fract(sin(vScreen.y / max(abs(vScreen.w), 1e-5)) * 43758.5453) + 0.01;
    if (rnd < uDitherThreshold) discard;
  }
`;

const FRAG = `
uniform sampler2D uMainTex;
uniform vec3 uBaseColor;
uniform float uAlphaTest;
uniform float uOpacity;
uniform int uPartMode;

uniform vec3 uLightDir;
uniform vec3 uLightColor;
uniform vec3 uTint;
uniform vec3 uBodyShadow;
uniform vec3 uFaceShadow;
uniform vec3 uHairShadow;
uniform float uShadowThreshold;
uniform float uLightSharpness;

uniform float uRimArea;
uniform float uRimStrength;
uniform vec3 uRimColor;
uniform float uHairSpec;
uniform float uGrayBrightness;
uniform float uDitherThreshold;

varying vec2 vUv;
varying vec3 vN;
varying vec3 vW;
varying vec3 vV;
varying vec4 vScreen;

void main() {
  vec4 albedo = texture2D(uMainTex, vUv);
  albedo.rgb *= uBaseColor;
  float alpha = albedo.a * uOpacity;
  if (uAlphaTest > 0.0 && alpha < uAlphaTest) discard;
  ${DITHER}

  vec3 N = normalize(vN);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(vV);
  vec3 L = normalize(uLightDir);
  vec3 col;

  if (uPartMode == 5) {
    col = albedo.rgb * uTint;
  } else if (uPartMode == 4) {
    col = albedo.rgb * uTint;
  } else if (uPartMode == 3) {
    col = albedo.rgb * uTint * uLightColor;
  } else {
    float lambert = dot(L, N);
    vec3 shadowTint = uBodyShadow;
    float sharp = max(uLightSharpness, 0.002);
    float rimK = 1.0;

    if (uPartMode == 1) {
      vec3 fillDir = normalize(mix(V, L, 0.35) + vec3(0.0, 0.25, 0.0));
      lambert += max(0.0, dot(fillDir, N)) * 0.42;
      shadowTint = uFaceShadow;
      sharp = max(sharp, 0.05);
      rimK = 0.45;
    } else if (uPartMode == 2) {
      shadowTint = uHairShadow;
      rimK = 0.65;
    }

    float lit = smoothstep(uShadowThreshold, uShadowThreshold + sharp, (lambert + 1.0) * 0.5);
    vec3 shade = lit * uTint + abs(1.0 - lit) * shadowTint;
    col = uLightColor * albedo.rgb * shade;

    if (uPartMode == 2 && uHairSpec > 0.001) {
      vec3 sd = normalize(vec3(L.x * 0.32, 1.25, L.z * 0.32 + 0.12));
      float raw = pow(clamp(dot(N, sd), 0.0, 1.0), 12.0);
      float strand = 0.5 + 0.5 * sin(vUv.x * 90.0 + vUv.y * 16.0);
      float band = raw * (1.0 + (strand * 2.0 - 1.0) * 0.28);
      float spec = (band > 0.48 ? raw * 0.08 : raw * 4.0) * lit;
      spec = min(spec, uHairSpec);
      col += mix(vec3(1.0), albedo.rgb + vec3(0.25), 0.35) * spec;
    } else if (uPartMode == 0) {
      vec3 H = normalize(L + V);
      col += uLightColor * pow(clamp(dot(H, N), 0.0, 1.0), 14.0) * 0.06 * lit;
    }

    float fresnel = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), uRimArea);
    col += fresnel * uRimColor * (uRimStrength * rimK);
  }

  col *= uGrayBrightness;
  #ifdef MX_OPAQUE
    alpha = 1.0;
  #endif
  gl_FragColor = vec4(col, alpha);
  #include <colorspace_fragment>
}
`;

const OUT_VERT = `
#include <common>
#include <morphtarget_pars_vertex>
#include <skinning_pars_vertex>

uniform float uOutlineWidth;
uniform float uOutlineScale;
uniform float uModelScale;
uniform float uOutlineZ;
varying vec2 vUv;
varying vec4 vScreen;

void main() {
  vUv = uv;
  #include <beginnormal_vertex>
  #include <morphnormal_vertex>
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <begin_vertex>
  #include <morphtarget_vertex>
  #include <skinning_vertex>

  vec4 wp = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
    wp = instanceMatrix * wp;
  #endif
  wp = modelMatrix * wp;

  float scale = max(uModelScale, 0.01);
  float dist = length(cameraPosition - wp.xyz) / scale;
  #ifdef USE_COLOR_ALPHA
    float weight = color.a;
  #else
    float weight = 1.0;
  #endif
  float cap = uOutlineWidth * uOutlineScale * 0.1 * scale;
  float off = min(weight * cap * dist * dist * 0.25, cap);
  vec3 n = length(objectNormal) > 1e-6 ? normalize(objectNormal) : vec3(0.0, 1.0, 0.0);
  transformed += n * off;

  #include <project_vertex>
  gl_Position.z += uOutlineZ * gl_Position.w;
  vScreen = gl_Position;
}
`;

const OUT_FRAG = `
uniform sampler2D uMainTex;
uniform vec3 uOutlineColor;
uniform float uAlbedoTintMix;
uniform float uDitherThreshold;
varying vec2 vUv;
varying vec4 vScreen;

void main() {
  ${DITHER}
  vec3 albedo = texture2D(uMainTex, vUv).rgb;
  vec3 ink = albedo * vec3(0.44, 0.36, 0.38);
  gl_FragColor = vec4(mix(uOutlineColor, ink, uAlbedoTintMix), 1.0);
  #include <colorspace_fragment>
}
`;

const MODE: Record<MxPart, number> = { body: 0, face: 1, hair: 2, eyemouth: 3, eyebrow: 4, halo: 5 };

export function createMxMaterial(src: THREE.Material, part: MxPart): THREE.ShaderMaterial {
  const s = src as THREE.MeshStandardMaterial;
  const transparent = Boolean(s.transparent);
  const mat = new THREE.ShaderMaterial({
    name: "MX_" + part + "_" + (s.name || "mat"),
    vertexShader: VERT,
    fragmentShader: FRAG,
    defines: transparent ? {} : { MX_OPAQUE: "" },
    uniforms: {
      uMainTex: { value: s.map ?? WHITE },
      uBaseColor: { value: s.color?.clone() ?? new THREE.Color(1, 1, 1) },
      uAlphaTest: { value: s.alphaTest ?? 0 },
      uOpacity: { value: s.opacity ?? 1 },
      uPartMode: { value: MODE[part] },
      uZCorrection: { value: part === "eyebrow" ? 0.15 : 0 },
      uModelScale: mxUniforms.modelScale,
      uLightDir: mxUniforms.lightDir,
      uLightColor: mxUniforms.lightColor,
      uTint: mxUniforms.tint,
      uBodyShadow: mxUniforms.bodyShadow,
      uFaceShadow: mxUniforms.faceShadow,
      uHairShadow: mxUniforms.hairShadow,
      uShadowThreshold: mxUniforms.shadowThreshold,
      uLightSharpness: mxUniforms.lightSharpness,
      uRimArea: mxUniforms.rimArea,
      uRimStrength: mxUniforms.rimStrength,
      uRimColor: mxUniforms.rimColor,
      uHairSpec: mxUniforms.hairSpec,
      uGrayBrightness: mxUniforms.grayBrightness,
      uDitherThreshold: mxUniforms.dither,
    },
    side: part === "halo" ? THREE.DoubleSide : s.side ?? THREE.FrontSide,
    transparent,
    depthWrite: transparent ? Boolean(s.depthWrite) : true,
  });
  mat.userData.isMx = true;
  return mat;
}

export function createMxOutlineMaterial(mesh: THREE.Mesh, src: THREE.Material, part: MxPart): THREE.ShaderMaterial {
  const s = src as THREE.MeshStandardMaterial;
  const hasAlpha = Boolean(mesh.geometry.attributes.color && mesh.geometry.attributes.color.itemSize >= 4);
  const preset = part === "face"
    ? { width: 0.032, color: srgb(0.68, 0.45, 0.38), mix: 0.25, z: 0.0002 }
    : part === "hair"
      ? { width: 0.052, color: srgb(0.28, 0.22, 0.25), mix: 0.72, z: 0.00035 }
      : { width: 0.05, color: srgb(0.24, 0.22, 0.25), mix: 0.48, z: 0.00015 };
  const mat = new THREE.ShaderMaterial({
    name: "MX_Outline_" + part,
    vertexShader: OUT_VERT,
    fragmentShader: OUT_FRAG,
    uniforms: {
      uMainTex: { value: s.map ?? WHITE },
      uOutlineWidth: { value: preset.width },
      uOutlineScale: mxUniforms.outlineScale,
      uModelScale: mxUniforms.modelScale,
      uOutlineZ: { value: preset.z },
      uOutlineColor: { value: preset.color },
      uAlbedoTintMix: { value: preset.mix },
      uDitherThreshold: mxUniforms.dither,
    },
    vertexColors: hasAlpha,
    side: THREE.BackSide,
  });
  mat.userData.isMxOutline = true;
  return mat;
}
