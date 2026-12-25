/* 咖啡粉與磨豆的 3D 零件（three.js），給 js/stage3d.js 用。
 *   grainMaterial  帶孔隙、會濕潤的咖啡材質（在 shader 裡算，不用貼圖）
 *   BedTop         粉層表面：膨脹、被水沖出的凹坑
 *   Macro          粉粒特寫：真實比例，1 單位＝1 公釐，顆粒大小抽樣自 PSD 模型
 *   Grinder        磨豆機場景：單位公分，刀盤間隙隨研磨刻度改變
 */
import * as THREE from 'three';

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const lerp = (a, b, k) => a + (b - a) * k;
const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
const GOLDEN = 2.399963;

/* ---------- 咖啡材質 ---------- */
const CELL_GLSL = `
vec3 gHash(vec3 p){ p = fract(p * vec3(.1031, .1030, .0973)); p += dot(p, p.yxz + 33.33); return fract((p.xxy + p.yxx) * p.zyx); }
vec2 gCell(vec3 p){ // x：到最近細胞中心的距離、y：細胞編號（亂數）
  vec3 b = floor(p - .5); float d = 9., id = 0.;
  for (int i = 0; i < 8; i++) { vec3 o = vec3(float(i & 1), float((i >> 1) & 1), float((i >> 2) & 1)); vec3 c = b + o; vec3 h = gHash(c);
    vec3 r = c + .5 + (h - .5) * .8 - p; float q = dot(r, r); if (q < d) { d = q; id = h.x; } }
  return vec2(sqrt(d), id); }
`;
/* opt：cell 細胞大小（本地單位）、bump 凹凸強度、pores 粉粒孔隙（true）或粉層顆粒（false）、instanced */
function grainMaterial(opt) {
  const u = { uCell: { value: 1 / opt.cell }, uBump: { value: opt.bump }, uWet: { value: 0 }, uTop: { value: 0 }, uDepth: { value: 0 } };
  const m = new THREE.MeshStandardMaterial(Object.assign({ roughness: 0.92, metalness: 0 }, opt.mat));
  m.userData.u = u;
  m.onBeforeCompile = sh => {
    Object.assign(sh.uniforms, u);
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vGP;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGP = position;\n#ifdef USE_INSTANCING\nvGP = position * length(instanceMatrix[0].xyz) + instanceMatrix[3].xyz;\n#endif');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGP; uniform float uCell, uBump, uWet, uTop, uDepth;\n' + CELL_GLSL)
      .replace('#include <color_fragment>', `#include <color_fragment>
        vec2 gc = gCell(vGP * uCell);
        float gWet = uWet;
        if (uDepth > 0.) gWet = uWet <= 0. ? 0. : smoothstep(-.06, .06, uWet * 1.2 - (uTop - vGP.y) / uDepth - (gc.y - .5) * .18);
        ${opt.pores ? 'float gH = smoothstep(.1, .45, gc.x); diffuseColor.rgb *= mix(.68, 1.08, gH);' : 'float gH = 1. - smoothstep(.1, .62, gc.x); diffuseColor.rgb *= mix(.42, 1.12, gH) * mix(.72, 1.32, gc.y);'}
        diffuseColor.rgb *= mix(vec3(1.), vec3(.40, .34, .30), gWet);`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, .34, gWet * .85);')
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        { vec3 dx = dFdx(-vViewPosition), dy = dFdy(-vViewPosition); vec3 r1 = cross(dy, normal), r2 = cross(normal, dx); float det = dot(dx, r1);
          float hx = dFdx(gH), hy = dFdy(gH); vec3 g = sign(det) * (hx * r1 + hy * r2) * uBump; float gl = length(g), lim = abs(det) * 1.6; if (gl > lim) g *= lim / gl;
          normal = normalize(abs(det) * normal - g); }`);
  };
  m.customProgramCacheKey = () => 'grain' + (opt.pores ? 1 : 0);
  return m;
}

// 豆表色 → 磨開後的粉色：畫面光線比色卡亮，先壓暗並稍微降低飽和
function groundColor(hex) { const c = new THREE.Color(hex), y = c.r * 0.3 + c.g * 0.59 + c.b * 0.11; return c.lerp(new THREE.Color(y, y, y), 0.12).multiplyScalar(0.62); }
// 玻璃：正面幾乎透明，越斜的地方越明顯，輪廓才看得出來
function glassMaterial(side) {
  const m = new THREE.MeshStandardMaterial({ color: 0xf2fbfb, roughness: 0.05, metalness: 0, transparent: true, opacity: 0.6, depthWrite: false, envMapIntensity: 1.8, side });
  m.onBeforeCompile = sh => { sh.fragmentShader = sh.fragmentShader.replace('#include <opaque_fragment>', 'float gf = pow(1. - abs(dot(normal, normalize(vViewPosition))), 2.2); diffuseColor.a = mix(.07, .62, gf) + min(.5, max(max(reflectedLight.directSpecular.r, reflectedLight.indirectSpecular.r) - .12, 0.));\n#include <opaque_fragment>'); };
  return m;
}

/* ---------- 顆粒形狀：用隨機平面切出來的碎片 ---------- */
function shard(seed, detail, flat) {
  const rnd = window.PSD.rng(seed * 7919 + 13);
  const g = new THREE.IcosahedronGeometry(1, detail), p = g.attributes.position, v = new THREE.Vector3();
  const planes = Array.from({ length: 8 }, () => {
    const n = new THREE.Vector3(rnd() * 2 - 1, rnd() * 2 - 1, rnd() * 2 - 1).normalize(); return { n, d: 0.5 + rnd() * 0.5 };
  });
  const sx = 0.85 + rnd() * 0.45, sy = flat * (0.7 + rnd() * 0.35), sz = 0.75 + rnd() * 0.3;
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).normalize();
    let r = 1.15;
    for (const q of planes) { const c = v.dot(q.n); if (c > 0.05) r = Math.min(r, q.d / c); }
    r *= 1 + 0.05 * Math.sin(v.x * 9 + seed) * Math.sin(v.y * 8 + seed * 2) * Math.sin(v.z * 10);
    p.setXYZ(i, v.x * r * sx * 0.5, v.y * r * sy * 0.5, v.z * r * sz * 0.5);   // 直徑約 1
  }
  g.deleteAttribute('uv');
  g.computeVertexNormals();
  return g;
}

/* 一批顆粒：分成幾種形狀的 InstancedMesh，用同一個索引操作 */
class Grains {
  constructor(count, material, { details = [1], variants = 4, flat = 1, seed = 1 } = {}) {
    this.group = new THREE.Group(); this.count = count; this.meshes = []; this.slot = new Uint16Array(count); this.idx = new Uint32Array(count);
    const nM = details.length * variants, per = new Array(nM).fill(0);
    for (let i = 0; i < count; i++) { const m = i % nM; this.slot[i] = m; this.idx[i] = per[m]++; }
    for (let k = 0; k < nM; k++) {
      const mesh = new THREE.InstancedMesh(shard(seed * 31 + k, details[Math.floor(k / variants)], flat), material, Math.max(1, per[k]));
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage); mesh.frustumCulled = false;
      this.meshes.push(mesh); this.group.add(mesh);
    }
    const rnd = window.PSD.rng(seed * 101 + 7);
    this.rot = new Float32Array(count * 9);
    const e = new THREE.Euler(), m4 = new THREE.Matrix4();
    for (let i = 0; i < count; i++) { m4.makeRotationFromEuler(e.set((rnd() - 0.5) * 1.6, rnd() * 6.28, (rnd() - 0.5) * 1.6)); const a = m4.elements; this.rot.set([a[0], a[1], a[2], a[4], a[5], a[6], a[8], a[9], a[10]], i * 9); }
  }
  put(i, x, y, z, s) {
    const a = this.meshes[this.slot[i]].instanceMatrix.array, o = this.idx[i] * 16, r = i * 9, R = this.rot;
    a[o] = R[r] * s; a[o + 1] = R[r + 1] * s; a[o + 2] = R[r + 2] * s; a[o + 3] = 0;
    a[o + 4] = R[r + 3] * s; a[o + 5] = R[r + 4] * s; a[o + 6] = R[r + 5] * s; a[o + 7] = 0;
    a[o + 8] = R[r + 6] * s; a[o + 9] = R[r + 7] * s; a[o + 10] = R[r + 8] * s; a[o + 11] = 0;
    a[o + 12] = x; a[o + 13] = y; a[o + 14] = z; a[o + 15] = 1;
  }
  color(i, c) { this.meshes[this.slot[i]].setColorAt(this.idx[i], c); }
  flush(colors) { for (const m of this.meshes) { m.instanceMatrix.needsUpdate = true; if (colors && m.instanceColor) m.instanceColor.needsUpdate = true; } }
  shadows(cast, recv) { for (const m of this.meshes) { m.castShadow = cast; m.receiveShadow = recv; } }
  dispose() { for (const m of this.meshes) { m.geometry.dispose(); m.dispose(); } }
}

/* 粉的顏色：烘焙色加上顆粒間的深淺差（外皮深、內部淺），銀皮是淡金色 */
function grainColor(base, rnd, out) { const k = 0.72 + rnd() * 0.62; return out.copy(base).multiplyScalar(k).lerp(new THREE.Color(0xc79a68), rnd() < 0.12 ? 0.16 : 0.03); }
const CHAFF = new THREE.Color(0xc49a63);
// 銀皮：淺焙與日曬留得多
function chaffRatio(g) { return ({ xlight: 0.05, light: 0.042, mlight: 0.034, medium: 0.026, mdark: 0.016, dark: 0.008, xdark: 0.004 }[g.roast] || 0.025) * (g.process === 'natural' ? 1.4 : 1); }

/* ---------- 粉層表面 ---------- */
class BedTop {
  constructor(material) {
    const NR = 18, NT = 56, pos = [0, 0, 0], idx = [];
    this.polar = [[0, 0]];
    for (let i = 1; i <= NR; i++) for (let j = 0; j < NT; j++) { this.polar.push([i / NR, j / NT * Math.PI * 2]); pos.push(0, 0, 0); }
    const at = (i, j) => i === 0 ? 0 : 1 + (i - 1) * NT + (j % NT);
    for (let j = 0; j < NT; j++) idx.push(0, at(1, j + 1), at(1, j));
    for (let i = 1; i < NR; i++) for (let j = 0; j < NT; j++) idx.push(at(i, j), at(i, j + 1), at(i + 1, j), at(i, j + 1), at(i + 1, j + 1), at(i + 1, j));
    const g = this.geo = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx);
    this.mesh = new THREE.Mesh(g, material); this.mesh.receiveShadow = true; this.mesh.frustumCulled = false;
  }
  // h(rf, θ) 回傳相對高度
  shape(R, y, h) {
    const p = this.geo.attributes.position;
    this.polar.forEach(([rf, th], i) => p.setXYZ(i, rf * R * Math.cos(th), y + h(rf, th), rf * R * Math.sin(th)));
    p.needsUpdate = true; this.geo.computeVertexNormals();
  }
}

/* ---------- 文字貼圖（尺標） ---------- */
function rulerTexture() {
  const c = document.createElement('canvas'); c.width = 1024; c.height = 128; const x = c.getContext('2d');
  x.fillStyle = '#e2dac9'; x.fillRect(0, 0, 1024, 128); x.fillStyle = '#4b3a2c'; x.font = '500 34px sans-serif'; x.textAlign = 'center';
  for (let i = 0; i <= 20; i++) { const X = 32 + i * 48; x.fillRect(X - 1.5, 0, 3, i % 5 ? 34 : 56); if (i % 5 === 0) x.fillText(String(i), X, 100); }
  x.font = '500 26px sans-serif'; x.fillText('mm', 1024 - 24, 40);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
}

function lights(scene, scale, size) {
  scene.add(new THREE.HemisphereLight(0xfff4e6, 0x6a4c3a, 0.8));
  const k = new THREE.DirectionalLight(0xfff1df, 2.7); k.position.set(-0.55 * scale, 0.75 * scale, 0.35 * scale); k.castShadow = true;
  k.shadow.mapSize.set(1024, 1024); k.shadow.radius = 3; k.shadow.bias = -0.0006; k.shadow.normalBias = 0.02 * size / 10;
  Object.assign(k.shadow.camera, { left: -size, right: size, top: size, bottom: -size, near: scale * 0.05, far: scale * 3 });
  const rim = new THREE.DirectionalLight(0xdfeeff, 0.9); rim.position.set(0.5 * scale, 0.4 * scale, -0.6 * scale);
  scene.add(k, k.target, rim);
  return k;
}

/* 一顆咖啡豆（長軸 x，平面朝下，中央線） */
function beanGeometry() {
  const g = new THREE.SphereGeometry(1, 26, 18), p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    let x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    if (y > 0) { const s = 0.04 * Math.sin(x * 3); const groove = Math.exp(-Math.pow((z - s) / 0.13, 2)); y = y * 0.42 - groove * 0.3 * (1 - x * x * 0.75); }
    p.setXYZ(i, x * 0.5, y * 0.31, z * 0.36);
  }
  g.computeVertexNormals();
  return g;
}

/* ================= 粉粒特寫 ================= */
class Macro {
  constructor(env, low) {
    this.low = low; this.N = low ? 3200 : 6500; this.max = this.N;
    const S = this.scene = new THREE.Scene(); S.environment = env; S.environmentIntensity = 0.35;
    lights(S, 30, 13).intensity = 2.2;
    this.mat = grainMaterial({ cell: 0.06, bump: 0.012, pores: true });
    this.chaffMat = new THREE.MeshStandardMaterial({ roughness: 0.7, side: THREE.DoubleSide });
    this.baseMat = grainMaterial({ cell: 0.12, bump: 0.05, pores: false });
    // 底盤、尺、對照用的整顆豆子
    this.props = new THREE.Group();
    const tray = new THREE.Mesh(new THREE.CylinderGeometry(17, 17, 0.8, 72).translate(0, -0.4, 0), new THREE.MeshStandardMaterial({ color: 0xb9ae9d, roughness: 0.8 }));
    tray.receiveShadow = true;
    const ruler = new THREE.Mesh(new THREE.BoxGeometry(21.33, 0.3, 2.66), [0, 1, 2, 3, 4, 5].map(i => new THREE.MeshStandardMaterial(i === 2 ? { map: rulerTexture(), roughness: 0.6 } : { color: 0xe6dfcf, roughness: 0.6 })));
    ruler.position.set(0, 0.15, 8.9); ruler.castShadow = ruler.receiveShadow = true;
    this.beanMat = new THREE.MeshStandardMaterial({ roughness: 0.55 });
    const bean = new THREE.Mesh(beanGeometry().scale(10, 10, 10), this.beanMat); bean.position.set(4.4, 1.5, -8.4); bean.rotation.set(0.15, 0.5, 0.08); bean.castShadow = bean.receiveShadow = true;
    this.props.add(tray, ruler, bean); S.add(this.props);
    // 粉堆底面（極細研磨時看到的就是它）
    const g = new THREE.PlaneGeometry(26, 26, 90, 90).rotateX(-Math.PI / 2);
    this.base = new THREE.Mesh(g, this.baseMat); this.base.receiveShadow = true; S.add(this.base);
    this.water = new THREE.Mesh(new THREE.PlaneGeometry(26, 26, 40, 40).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.45, roughness: 0.06, depthWrite: false }));
    this.water.visible = false; S.add(this.water);
    this.bub = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 14, 10), new THREE.MeshStandardMaterial({ color: 0xe8d2b4, roughness: 0.08, transparent: true, opacity: 0.42, depthWrite: false }), 40);
    this.bub.frustumCulled = false; this.bub.visible = false; S.add(this.bub);
    this.grains = [];
    this.wet = 0;
  }
  // 依粒徑分佈鋪一堆粉
  build(g) {
    if (this.key === g.key) return;
    this.key = g.key;
    this.grains.forEach(x => { this.scene.remove(x.group); x.dispose(); }); this.grains = [];
    const P = window.PSD, m = P.model(g), rnd = P.rng(4242), base = groundColor(g.color);
    this.base.material.color.copy(base).multiplyScalar(0.85); this.beanMat.color.copy(base).multiplyScalar(0.82); this.beanMat.roughness = g.oil;
    const d50 = P.quantile(m, 0.5) / 1000;
    this.baseMat.userData.u.uCell.value = 1 / clamp(d50 * 0.8, 0.07, 0.5);
    // 粉堆外形：中央約 2 mm 高，往外變薄；越細越容易結塊
    const clump = smooth(420, 120, g.dMean) * 0.5, HX = 6.6, HZ = 5.2;
    const mound = (x, z) => { const q = Math.sqrt((x / HX) ** 2 + (z / HZ) ** 2); const n = Math.sin(x * 1.3 + 1) * Math.cos(z * 1.7) + 0.6 * Math.sin(x * 3.1 + z * 2.3) + 0.35 * Math.sin(x * 6.3 - z * 5.1); return Math.max(0, 1.9 * (1 - smooth(0.15, 1.12, q + 0.03 * n)) + clump * n * (1 - smooth(0.6, 1, q))); };
    const bp = this.base.geometry.attributes.position;
    for (let i = 0; i < bp.count; i++) { const x = bp.getX(i), z = bp.getZ(i), h = mound(x, z); bp.setY(i, h > 0.02 ? h - 0.03 : -0.6); if (Math.abs(x) > 11 || Math.abs(z) > 9) bp.setXYZ(i, clamp(x, -11, 11), -0.6, clamp(z, -9, 9)); }
    bp.needsUpdate = true; this.base.geometry.computeVertexNormals();
    // 粒徑清單：每一級的體積比例換成顆數；總數有上限，超過時優先保留大顆的
    const BINS = 46, lo = Math.log(28), hi = Math.log(3200), st = (hi - lo) / BINS, area = Math.PI * HX * HZ, dm = clamp(d50, 0.12, 1.6);
    const vol = area * dm * 0.85, list = [];
    let left = this.max;
    for (let i = BINS - 1; i >= 0; i--) {
      const d = Math.exp(lo + (i + 0.5) * st) / 1000, v = P.density(m, d * 1000) * st * vol, n = Math.min(v / (0.42 * d * d * d), left * (d < 0.12 ? 0.3 : 0.6));
      const c = Math.floor(n) + (rnd() < n % 1 ? 1 : 0); left -= c;
      for (let k = 0; k < c; k++) list.push(d * Math.exp((rnd() - 0.5) * st));
    }
    for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
    list.sort((a, b) => (b > 0.12) - (a > 0.12));    // 細粉最後灑，落在大顆粒上
    const chaff = chaffRatio(g), big = [], small = [], flakes = [];
    list.forEach(d => (d > 0.2 && rnd() < chaff ? flakes : d > 0.3 ? big : small).push(d));
    // 堆疊：高度圖，每顆落在腳下最高點
    const G = 200, W = 24, cs = W / G, H = new Float32Array(G * G), col = new THREE.Color();
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) H[j * G + i] = mound((i + 0.5) * cs - W / 2, (j + 0.5) * cs - W / 2);
    const place = (arr, grains, off) => arr.forEach((d, k) => {
      const stray = rnd() < 0.06, a = rnd() * 6.283, q = stray ? 1 + rnd() * rnd() * 0.55 : Math.sqrt(rnd()) * 1.04, x = q * HX * Math.cos(a), z = q * HZ * Math.sin(a);
      const r = d * 0.42, i0 = Math.max(0, Math.floor((x - r + W / 2) / cs)), i1 = Math.min(G - 1, Math.floor((x + r + W / 2) / cs)), j0 = Math.max(0, Math.floor((z - r + W / 2) / cs)), j1 = Math.min(G - 1, Math.floor((z + r + W / 2) / cs));
      let top = 0, sum = 0, n = 0;
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const h = H[j * G + i]; top = Math.max(top, h); sum += h; n++; }
      const rest = lerp(sum / Math.max(1, n), top, 0.45), y = rest + d * 0.36;
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) H[j * G + i] = Math.max(H[j * G + i], y + d * 0.24);
      grains.put(k, x, y, z, grains.flake ? Math.min(1.5, d * 1.5) : d);
      grains.color(k, grains.flake ? col.copy(CHAFF).multiplyScalar(0.75 + rnd() * 0.4) : grainColor(base, rnd, col));
    });
    if (big.length) { const B = new Grains(big.length, this.mat, { details: [this.low ? 1 : 2], variants: 7, flat: 0.8, seed: 3 }); place(big, B); this.grains.push(B); }
    if (small.length) { const s = new Grains(small.length, this.mat, { details: [this.low ? 0 : 1], variants: 5, flat: 0.9, seed: 9 }); place(small, s); this.grains.push(s); }
    if (flakes.length) { const f = new Grains(flakes.length, this.chaffMat, { details: [1], variants: 3, flat: 0.1, seed: 15 }); f.flake = true; place(flakes, f); this.grains.push(f); }   // 銀皮是薄片
    this.grains.forEach(x => { x.flush(true); x.shadows(true, true); this.scene.add(x.group); });
    this.H = H; this.total = list.length;
  }
  // 放大鏡：wet 濕潤程度、level 水位（0–1）、gas 排氣量、liquid 液體顏色
  state({ wet, level, gas, liquid }, now) {
    this.mat.userData.u.uWet.value = this.baseMat.userData.u.uWet.value = wet;
    this.chaffMat.color.setScalar(1 - 0.45 * wet);
    this.water.visible = level > 0.01;
    if (this.water.visible) {
      this.water.position.y = lerp(1.2, 3.6, level); this.water.material.color.copy(liquid); this.water.material.opacity = lerp(0.22, 0.5, level);
      const p = this.water.geometry.attributes.position, t = now / 600;
      for (let i = 0; i < p.count; i++) { const x = p.getX(i), z = p.getZ(i); p.setY(i, 0.05 * Math.sin(x * 1.9 + t * 3) + 0.04 * Math.sin(z * 2.6 - t * 2.4)); }
      p.needsUpdate = true; this.water.geometry.computeVertexNormals();
    }
    this.bub.visible = gas > 0.01;
    if (this.bub.visible) {
      const m = new THREE.Matrix4(), n = Math.round(40 * clamp(gas, 0.15, 1));
      for (let i = 0; i < 40; i++) {
        const ph = (now / 2600 + i * 0.137) % 1, a = i * GOLDEN, r = 4.6 * Math.sqrt((i + 0.5) / 40), s = i < n ? (0.12 + (i % 5) * 0.07) * Math.sin(Math.PI * Math.min(1, ph * 1.05)) : 0;
        m.makeScale(s, s * 0.9, s).setPosition(r * Math.cos(a), 2 + 0.7 * ph, r * Math.sin(a) * 0.8); this.bub.setMatrixAt(i, m);
      }
      this.bub.instanceMatrix.needsUpdate = true;
    }
  }
}

/* ================= 磨豆機 ================= */
// 刀盤：n 齒數、twist 螺旋、gap 與顆粒的放大倍率
const BURRS = {
  conical: { kind: 'conical', r: 2.0, n: 7, housing: 0x9ed1bd, accent: 0x5c8c80, crank: true, name: '錐刀' },
  flat: { kind: 'flat', r: 2.5, n: 26, housing: 0xf0e6d4, accent: 0xb87a4c, name: '平刀' },
  premium: { kind: 'flat', r: 3.15, n: 40, housing: 0x54616b, accent: 0xd9a35a, name: '大平刀' },
  blade: { kind: 'blade', r: 3.2, housing: 0xe58f7f, accent: 0x5a4a44, name: '刀片' }
};
const HB = 12.2, HT = 17.4;      // 刀艙底、頂（公分）
const CUP_R = 3.0, CUP_Y = 1.15; // 接粉杯內徑、內底
const HOP = [[1.1, HT], [1.35, HT + 0.4], [4.3, HT + 4.2], [4.3, HT + 6.4]];  // 豆槽內輪廓

function lathe(prof, seg, mat) { const m = new THREE.Mesh(new THREE.LatheGeometry(prof.map(p => new THREE.Vector2(p[0], p[1])), seg || 48), mat); m.castShadow = m.receiveShadow = true; return m; }
function warp(geo, fn) { const p = geo.attributes.position; for (let i = 0; i < p.count; i++) { const q = fn(p.getX(i), p.getY(i), p.getZ(i)); p.setXYZ(i, q[0], q[1], q[2]); } geo.computeVertexNormals(); return geo; }
const saw = x => { const k = ((x % 1) + 1) % 1; return k < 0.8 ? k / 0.8 : (1 - k) / 0.2; };

class Grinder {
  constructor(env, low, cutPlanes) {
    this.low = low; this.cut = cutPlanes;
    const S = this.scene = new THREE.Scene(); S.environment = env; S.environmentIntensity = 0.45;
    lights(S, 60, 22);
    const std = (c, r, me, extra) => new THREE.MeshStandardMaterial(Object.assign({ color: c, roughness: r, metalness: me || 0 }, extra));
    const cutM = { clippingPlanes: cutPlanes, clipIntersection: true, clipShadows: true, side: THREE.DoubleSide };
    this.m = {
      wood: std(0x9c6540, 0.75), steel: std(0xd3d6da, 0.3, 0.85), dark: std(0x54575e, 0.45, 0.6), glass: glassMaterial(THREE.FrontSide),
      house: std(0xffffff, 0.6, 0, cutM), accent: std(0xffffff, 0.65), burr: std(0xc9ccd2, 0.28, 0.9), burrOut: std(0xaeb3bb, 0.34, 0.9, cutM), counter: std(0x7c5338, 0.85), bean: std(0xffffff, 0.5)
    };
    const fixed = this.fixed = new THREE.Group(); S.add(fixed);
    fixed.add(lathe([[0, -1.6], [14.5, -1.6], [15, -0.8], [14.5, 0], [0, 0]], 64, this.m.counter));
    fixed.add(lathe([[0, 0], [5.6, 0], [5.8, 0.4], [5.5, 0.9], [0, 0.9]], 48, this.m.wood));
    const post = this.post = new THREE.Mesh(new THREE.CylinderGeometry(0.75, 0.75, 14.5, 20).translate(0, 7.6, -4.6), this.m.dark); post.castShadow = true; fixed.add(post);
    // 接粉杯
    const cup = lathe([[0, 0.9], [CUP_R + 0.12, 0.9], [CUP_R + 0.2, 1.1], [CUP_R + 0.2, 7.2], [CUP_R, 7.2], [CUP_R, CUP_Y], [0, CUP_Y]], 56, this.m.glass); cup.castShadow = false; cup.renderOrder = 4; this.cup = cup; fixed.add(cup);
    // 粉堆：表面＋側面
    this.pileMat = grainMaterial({ cell: 0.16, bump: 0.08, pores: false });
    this.pile = new BedTop(this.pileMat); fixed.add(this.pile.mesh);
    this.pileSide = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 56, 1, true).translate(0, 0.5, 0), this.pileMat); fixed.add(this.pileSide);
    // 顆粒：粉堆表面、落下中的粉、飛散的銀皮
    this.grainMat = grainMaterial({ cell: 0.05, bump: 0.02, pores: true });
    this.nPile = low ? 900 : 2400; this.nFall = low ? 220 : 520;
    this.gPile = new Grains(this.nPile, this.grainMat, { details: [0, 1], variants: 3, flat: 0.8, seed: 21 });
    this.gFall = new Grains(this.nFall, this.grainMat, { details: [0], variants: 3, flat: 0.8, seed: 23 });
    this.gChaff = new Grains(36, std(0xd9b67e, 0.8, 0, { side: THREE.DoubleSide }), { details: [0], variants: 2, flat: 0.15, seed: 29 });
    [this.gPile, this.gFall, this.gChaff].forEach(g => { g.shadows(g === this.gPile, true); S.add(g.group); });
    // 豆子
    this.nBean = low ? 90 : 170;
    this.beans = new THREE.InstancedMesh(beanGeometry(), this.m.bean, this.nBean); this.beans.castShadow = this.beans.receiveShadow = true; this.beans.frustumCulled = false; S.add(this.beans);
    const rnd = window.PSD.rng(77), e = new THREE.Euler(), c = new THREE.Color();
    this.beanQ = []; for (let i = 0; i < this.nBean; i++) { this.beanQ.push(new THREE.Quaternion().setFromEuler(e.set(rnd() * 6.28, rnd() * 6.28, rnd() * 6.28))); const k = 0.86 + rnd() * 0.28; this.beans.setColorAt(i, c.setRGB(k, k, k)); }
    // 豆槽體積表（高度 → 累積體積）
    this.hopV = []; let v = 0; const top = HOP[HOP.length - 1][1]; for (let y = HT; y <= top; y += 0.1) { this.hopV.push([v, y]); const r = this.hopR(y); v += Math.PI * r * r * 0.1; }
    this.spin = 0; this.p = 0;
  }
  hopR(y) { for (let i = 0; i < HOP.length - 1; i++) if (y <= HOP[i + 1][1]) return lerp(HOP[i][0], HOP[i + 1][0], clamp((y - HOP[i][1]) / (HOP[i + 1][1] - HOP[i][1]), 0, 1)); return HOP[HOP.length - 1][0]; }
  hopY(v) { const t = this.hopV; if (v <= 0) return HT + v * 0.35; for (let i = 1; i < t.length; i++) if (t[i][0] >= v) return lerp(t[i - 1][1], t[i][1], (v - t[i - 1][0]) / (t[i][0] - t[i - 1][0])); return t[t.length - 1][1]; }

  build(g) {
    if (this.key === g.key) return;
    this.key = g.key; this.g = g;
    const B = this.B = BURRS[g.grinder] || BURRS.conical, base = groundColor(g.color);
    if (this.body) { this.scene.remove(this.body); this.body.traverse(o => { if (o.geometry) o.geometry.dispose(); }); }
    const body = this.body = new THREE.Group(); this.scene.add(body); this.rotor = new THREE.Group(); body.add(this.rotor);
    this.m.house.color.set(B.housing); this.m.accent.color.set(B.accent);
    this.m.bean.color.copy(base).multiplyScalar(0.85); this.m.bean.roughness = g.oil; this.pileMat.color.copy(base).multiplyScalar(0.95);
    // 間隙：為了看得到，放大約 4 倍
    const gap = this.gap = clamp(g.dMean / 1000 * 0.4, 0.03, 0.62);
    this.vDose = Math.min(g.dose, 45);
    this.post.visible = B.kind !== 'blade';
    if (B.kind === 'blade') this.blade(body, B); else {
      const R = B.r + 1.35;
      body.add(lathe([[R, HB - 0.2], [R + 0.35, HB], [R + 0.35, HT - 0.1], [R, HT + 0.3], [1.2, HT + 0.3], [1.2, HT - 0.05], [R - 0.35, HT - 0.05], [R - 0.35, HB], [R, HB - 0.2]], 64, this.m.house));
      body.add(lathe([[R + 0.36, HB + 0.5], [R + 0.5, HB + 0.6], [R + 0.5, HB + 1.1], [R + 0.36, HB + 1.2]], 64, this.m.accent));  // 刻度環
      for (let i = 0; i < 24; i++) { const a = i / 24 * 6.283, t = new THREE.Mesh(new THREE.BoxGeometry(0.06, i % 6 ? 0.22 : 0.42, 0.06), this.m.dark); t.position.set((R + 0.52) * Math.cos(a), HB + 0.85, (R + 0.52) * Math.sin(a)); body.add(t); }
      // 出粉口
      body.add(lathe([[1.05, HB - 2.6], [1.25, HB - 2.6], [R, HB - 0.25], [R - 0.3, HB - 0.2], [1.05, HB - 2.3]], 40, this.m.house));
      const arm = new THREE.Mesh(new THREE.BoxGeometry(1.7, 2.2, 5 - R + 1).translate(0, HB + 1.6, -(R + 5) / 2), this.m.dark); arm.castShadow = true; body.add(arm);
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, B.crank ? 12.2 : HT - HB + 0.6, 14).translate(0, HB + (B.crank ? 6 : 2.4), 0), this.m.steel); shaft.castShadow = true; this.rotor.add(shaft);
      if (B.kind === 'conical') this.conical(body, B, gap); else this.flats(body, B, gap);
      if (B.crank) {
        const y = HB + 12, bar = new THREE.Mesh(new THREE.BoxGeometry(8.4, 0.3, 0.9).translate(3.8, y, 0), this.m.steel), kn = lathe([[0, y + 0.1], [0.7, y + 0.2], [0.55, y + 1.2], [0.95, y + 2.3], [0.6, y + 3], [0, y + 3.05]], 24, this.m.wood);
        bar.castShadow = true; kn.position.x = 7.4; this.rotor.add(bar, kn);
      }
      const hop = lathe(HOP.concat(HOP.slice().reverse().map(q => [q[0] + 0.16, q[1]])), 56, this.m.glass); hop.castShadow = false; hop.renderOrder = 4; body.add(hop);
    }
    // 顆粒大小：從同一份分佈抽樣；磨豆場景顆粒約放大 1.8 倍才看得清楚
    const P = window.PSD, m = P.model(g), rnd = P.rng(99), col = new THREE.Color(), chaff = chaffRatio(g);
    const size = () => clamp(P.sample(m, rnd) / 1e4 * 1.8, 0.035, 0.32);
    this.sPile = Float32Array.from({ length: this.nPile }, size); this.sFall = Float32Array.from({ length: this.nFall }, size);
    this.rPile = Float32Array.from({ length: this.nPile }, rnd); this.rFall = Float32Array.from({ length: this.nFall * 3 }, rnd);
    for (let i = 0; i < this.nPile; i++) this.gPile.color(i, rnd() < chaff ? CHAFF : grainColor(base, rnd, col));
    for (let i = 0; i < this.nFall; i++) this.gFall.color(i, grainColor(base, rnd, col));
    this.pileMat.userData.u.uCell.value = 1 / clamp(g.dMean / 1e4 * 1.6, 0.05, 0.26);
    this.gChaff.flush(true); this.gPile.flush(true); this.gFall.flush(true);
    this.set(this.p, 0, 0);
  }
  conical(body, B, gap) {
    const y0 = HB + 0.5, h = 3.6, r0 = B.r, r1 = 0.75;    // 內錐：下寬上窄
    const rad = y => lerp(r0, r1, Math.pow(clamp((y - y0) / h, 0, 1), 0.85));
    const inner = warp(new THREE.CylinderGeometry(1, 1, h, 168, 24).translate(0, y0 + h / 2, 0), (x, y, z) => {
      const l = Math.hypot(x, z); if (l < 1e-6) return [0, y, 0]; const a = Math.atan2(z, x), k = (y - y0) / h, r = rad(y) + lerp(0.1, 0.34, k) * (saw(a / 6.2832 * B.n + k * 1.1) - 0.5) + 0.08 * (1 - k) * (saw(a / 6.2832 * B.n * 6 + k * 2) - 0.5);
      return [x / l * r * l, y, z / l * r * l];
    });
    const i = new THREE.Mesh(inner, this.m.burr); i.castShadow = i.receiveShadow = true; this.rotor.add(i);
    const R = B.r + 1.0, ring = [];
    for (let k = 0; k <= 16; k++) { const y = y0 + 0.1 + k / 16 * 2.7; ring.push([rad(y) + 0.2 + gap + k / 16 * 0.55, y]); }
    ring.push([R, y0 + 2.8], [R, y0 + 0.1], ring[0]);
    const o = lathe(ring, 168, this.m.burrOut); warp(o.geometry, (x, y, z) => { const l = Math.hypot(x, z), a = Math.atan2(z, x); if (l > R - 0.05) return [x, y, z]; const q = l + 0.16 * saw(a / 6.2832 * 22 - (y - y0) * 0.5); return [x / l * q, y, z / l * q]; }); body.add(o);
    this.exit = [B.r, y0];
  }
  flats(body, B, gap) {
    const yM = HB + 2.6, t = 0.75, ri = B.r * 0.42;
    const disc = (sgn) => {
      const g = new THREE.RingGeometry(ri, B.r, 260, 10).rotateX(sgn > 0 ? -Math.PI / 2 : Math.PI / 2);
      warp(g, (x, y, z) => { const r = Math.hypot(x, z), a = Math.atan2(z, x), k = clamp((r - ri) / (B.r - ri), 0, 1), d = lerp(0.42, 0.07, Math.pow(k, 0.7)); return [x, -sgn * d * saw(a / 6.2832 * B.n * (k > 0.72 ? 3 : 1) * 1 + sgn * k * 1.6) - sgn * lerp(0.35, 0, k), z]; });
      return g;
    };
    const low = new THREE.Group(), top = new THREE.Group();
    low.add(new THREE.Mesh(disc(1), this.m.burr), lathe([[0, -t - 0.3], [B.r, -t - 0.3], [B.r, 0]], 72, this.m.burr), lathe([[0, 0.25], [ri * 0.5, 0.15], [ri, -0.35]], 40, this.m.steel));
    top.add(new THREE.Mesh(disc(-1), this.m.burrOut), lathe([[B.r, 0], [B.r, t], [ri, t], [ri, 0.35]], 72, this.m.burrOut));
    low.position.y = yM; top.position.y = yM + gap; this.rotor.add(low); body.add(top);
    body.add(lathe([[ri, yM + gap + t], [1.2, HT - 0.1]], 40, this.m.burrOut));
    this.exit = [B.r + 0.2, yM];
  }
  blade(body, B) {
    // 刀片式：豆子和粉都在同一個艙裡被打碎，不經過出粉口
    const y = 6.2, R = B.r;
    body.add(lathe([[0, 0.9], [R + 1, 0.9], [R + 1.2, 1.6], [R + 0.9, y - 0.4], [0, y - 0.4]], 56, this.m.accent), lathe([[0, y - 0.4], [R + 0.5, y - 0.4], [R + 0.5, y + 4.4], [R + 0.05, y + 4.4], [R + 0.05, y], [0, y]], 56, this.m.house));
    const dome = lathe([[R + 0.35, y + 4.4], [R + 0.4, y + 6.5], [R - 0.6, y + 8.6], [0, y + 9.3]], 48, this.m.glass); dome.castShadow = false; dome.renderOrder = 4; body.add(dome);
    const hub = lathe([[0, y], [0.6, y], [0.5, y + 1], [0, y + 1.1]], 24, this.m.dark); this.rotor.add(hub);
    [1, -1].forEach(s => { const b = new THREE.Mesh(new THREE.BoxGeometry(2.5, 0.1, 0.62).translate(1.35, 0, 0), this.m.steel); b.position.y = y + 0.75; b.rotation.set(0.35 * s, s > 0 ? 0 : Math.PI, s * 0.12); b.castShadow = true; this.rotor.add(b); });
    this.exit = [R, y];
  }
  // 圓錐形粉堆（安息角約 32°，裝滿杯底後整體上升）
  pileH(V, R, s) { const cone = Math.cbrt(3 * V * s * s / Math.PI); return cone / s <= R ? cone : (V + 2 / 3 * Math.PI * s * R * R * R) / (Math.PI * R * R); }
  // p：進度 0–1；now 毫秒；dt 秒；run 是否正在磨
  set(p, now, dt, run) {
    if (!this.g) return;
    this.p = p; const B = this.B, g = this.g, blade = B.kind === 'blade';
    this.spin += (run ? 1 : 0) * dt * (blade ? 38 : { low: 3.2, std: 7, high: 12 }[g.rpm || 'std'] * (B.crank ? 0.75 : 1)); this.rotor.rotation.y = -this.spin;
    // 豆子：越下面越早被磨掉，上面的跟著往下掉
    const m4 = new THREE.Matrix4(), v3 = new THREE.Vector3(), sc = new THREE.Vector3(), n = Math.min(this.nBean, Math.round(this.vDose / 0.14)), V = this.vDose * 2.55, zero = new THREE.Matrix4().makeScale(0, 0, 0), kB = this.low ? 1.2 : 1;
    const cy = 6.2;
    for (let i = 0; i < this.nBean; i++) {
      if (i >= n) { this.beans.setMatrixAt(i, zero); continue; }
      const f = (i + 0.5) / n, a = i * GOLDEN, q = Math.sqrt((i * 0.618) % 1);
      if (blade) {
        const s = clamp(1 - (p - f * 0.25) / 0.6, 0, 1), w = run ? this.spin * (0.35 + 0.2 * (i % 3)) : 0, r = q * (B.r - 0.55);
        if (s <= 0.02) { this.beans.setMatrixAt(i, zero); continue; }
        v3.set(r * Math.cos(a - w), cy + 0.45 + f * n * 0.37 / (Math.PI * B.r * B.r) * 1.9 + (run ? 0.35 * Math.abs(Math.sin(now / 45 + i * 2.1)) : 0), r * Math.sin(a - w)); sc.setScalar(s * kB);
      } else {
        const v = f * V - p * 1.02 * V - (run ? 0.12 * Math.sin(now / 60 + i) : 0), y = this.hopY(v) + 0.25;
        if (y < HT - 1.6 || p >= 1) { this.beans.setMatrixAt(i, zero); continue; }
        const r = q * Math.max(0.12, this.hopR(y) - 0.62); v3.set(r * Math.cos(a), y, r * Math.sin(a)); sc.setScalar(kB);
      }
      m4.compose(v3, this.beanQ[i], sc); this.beans.setMatrixAt(i, m4);
    }
    this.beans.instanceMatrix.needsUpdate = true;
    // 粉堆（鬆粉約 2.7 cc/g）
    const Rc = blade ? B.r : CUP_R, y0 = blade ? cy + 0.02 : CUP_Y + 0.01, s = 0.62 * (run ? 1 : 0.85), Vp = this.vDose * 2.7 * (blade ? smooth(0, 1, p) : p), H = this.pileH(Math.max(1e-4, Vp), Rc, s), Rb = Math.min(Rc - 0.03, H / s), on = Vp > 0.05;
    const hAt = (rf, th) => Math.max(0, H - s * rf * Rb) + 0.05 * Math.sin(th * 5 + rf * 9) * Math.min(1, H);
    this.cup.visible = !blade;
    this.pile.mesh.visible = this.pileSide.visible = this.gPile.group.visible = on;
    if (on) {
      this.pile.shape(Rb, y0, hAt); const edge = Math.max(0.001, H - s * Rb); this.pileSide.scale.set(Rb, edge, Rb); this.pileSide.position.y = y0;
      const show = this.nPile * clamp((Rb / Rc) ** 2 * 1.05, 0.08, 1);
      for (let i = 0; i < this.nPile; i++) {
        if (i > show) { this.gPile.put(i, 0, -50, 0, 0); continue; }
        const side = this.rPile[i] < 0.14 && edge > 0.3, th = i * GOLDEN, rf = side ? 0.995 : Math.sqrt((i + 0.5) / show) * 0.99, sz = this.sPile[i], y = side ? y0 + ((i * 0.377) % 1) * edge : y0 + hAt(rf, th) + sz * 0.2;
        const w = blade && run ? this.spin * 0.3 : 0; this.gPile.put(i, rf * Rb * Math.cos(th - w), y, rf * Rb * Math.sin(th - w), sz);
      }
      this.gPile.flush();
    }
    // 落下的粉與銀皮
    const fall = run && p < 0.995; this.gFall.group.visible = this.gChaff.group.visible = !!fall;
    if (fall) {
      const [er, ey] = this.exit, tipY = y0 + H, cy2 = HB - 2.5;
      for (let i = 0; i < this.nFall; i++) {
        const a = this.rFall[i * 3], b = this.rFall[i * 3 + 1], c = this.rFall[i * 3 + 2], ph = (now / 620 + a) % 1, th = b * 6.283 - (blade ? this.spin * 0.4 : this.spin * 0.15);
        let x, y, z;
        if (blade) { const r = Rc * Math.sqrt(c) * 0.95; x = r * Math.cos(th); z = r * Math.sin(th); y = y0 + H + 2.6 * Math.abs(Math.sin(now / 160 * (0.6 + a) + b * 9)) * c; }
        else if (ph < 0.42) { const k = ph / 0.42, r = lerp(er + 0.1, 0.85 * Math.sqrt(c), smooth(0.1, 1, k)); x = r * Math.cos(th); z = r * Math.sin(th); y = lerp(ey, cy2, k * k * 0.5 + k * 0.5); }
        else { const k = (ph - 0.42) / 0.58, r = 0.85 * Math.sqrt(c) * (1 + k * 0.7); x = r * Math.cos(th); z = r * Math.sin(th); y = lerp(cy2, tipY - r * s, k * k * 0.65 + k * 0.35); }
        this.gFall.put(i, x, y, z, this.sFall[i]);
      }
      this.gFall.flush();
      const nC = Math.round(36 * clamp(chaffRatio(g) / 0.05, 0.1, 1));
      for (let i = 0; i < 36; i++) { const ph = (now / 2600 + i * 0.173) % 1, r = 1 + ph * 3.4, th = i * GOLDEN + ph * 2.2; this.gChaff.put(i, r * Math.cos(th), lerp(blade ? 13 : HB - 2.6, 0.95, ph), r * Math.sin(th), i < nC ? 0.16 + 0.05 * (i % 3) : 0); }
      this.gChaff.flush();
    }
  }
}

window.Coffee3D = { grainMaterial, glassMaterial, groundColor, Grains, BedTop, Macro, Grinder, grainColor, chaffRatio, CHAFF, BURRS };
