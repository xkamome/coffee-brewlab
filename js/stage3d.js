/* 沖煮檯的 3D 版（three.js）。模型由 blender/brewers.py 產生，經 build.js 轉成 js/models.js（gzip＋base64 的 GLB）。
 * 吃的狀態和 Draw.svg() 相同（ui.js 的 drawFrame 組出來的 ds），另外多了 ds.g（這次研磨的粉）與實際公克數，所以粉量、水量會反映在高度上。
 * 三個場景共用一個 renderer：brew 沖煮檯、grind 磨豆機、macro 粉粒特寫；沖煮時角落的放大鏡也是 macro 場景。
 * 填充體（液體、粉層）用兩片裁切平面控制上下界，再蓋一片圓盤當液面；半徑由 Blender 匯出的內輪廓 profile 內插。
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const C3 = window.Coffee3D;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const lerp = (a, b, k) => a + (b - a) * k;
const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
const GOLDEN = 2.399963;
const SLOW_MS = 45;                               // 中位數影格時間超過就先降畫質，再不行才退回 SVG
const LOOSE = 2.5;                                // 鬆粉體積 cc/g
const WEDGE = [-66, 58].map(d => d * Math.PI / 180);  // 剖面切掉的扇形（從 +z 往 +x 量），避開把手

// 預設視角（theta、phi）
const VIEW = { brew: [-0.3, 1.12], grind: [-0.24, 1.2], macro: [0.12, 0.72] };
// 每種器具的動畫類型
const RIGS = {
  cone: { kind: 'perc', kettle: true }, origami: { kind: 'perc', kettle: true }, flat: { kind: 'perc', kettle: true },
  chemex: { kind: 'perc', kettle: true }, clever: { kind: 'perc', kettle: true, valve: true },
  phin: { kind: 'perc', kettle: true, milk: true }, tower: { kind: 'perc', drip0: true },
  press: { kind: 'steep', kettle: true }, aero: { kind: 'steep', kettle: true }, jar: { kind: 'steep' },
  siphon: { kind: 'siphon', lowMax: 0.62 }, espresso: { kind: 'espresso' }, moka: { kind: 'moka' }, cezve: { kind: 'cezve' }
};

function rgb(tds) { const c = window.Draw.coffeeRGB(tds); return new THREE.Color().setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace); }
function webglOK() {
  try { const c = document.createElement('canvas'); return !!c.getContext('webgl2'); } catch (e) { return false; }
}
async function modelBuffer() {
  const bin = Uint8Array.from(atob(window.BREWER_GLB), c => c.charCodeAt(0));
  return new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

class Fill {
  constructor(mesh, bedMat) {
    this.mesh = mesh;
    this.prof = JSON.parse(mesh.userData.profile);
    this.y0 = this.prof[0][1]; this.y1 = this.prof[this.prof.length - 1][1];
    this.top = new THREE.Plane(new THREE.Vector3(0, -1, 0), this.y1);
    this.bot = new THREE.Plane(new THREE.Vector3(0, 1, 0), -this.y0);
    this.bed = mesh.userData.key === 'bed';
    // 累積體積表（cc）
    this.vol = [[0, this.y0]]; const n = 80; let v = 0;
    for (let i = 0; i < n; i++) { const y = lerp(this.y0, this.y1, (i + 0.5) / n), r = this.radius(y); v += Math.PI * r * r * (this.y1 - this.y0) / n * 1e6; this.vol.push([v, lerp(this.y0, this.y1, (i + 1) / n)]); }
    this.cc = v;
    const clip = { clippingPlanes: [this.top, this.bot], clipShadows: true, side: THREE.DoubleSide };
    if (this.bed) { this.mat = bedMat(clip); mesh.material = this.mat; mesh.castShadow = false; mesh.receiveShadow = true; return; }
    const milk = mesh.material.name === 'milk';
    const base = { roughness: milk ? 0.5 : 0.12, metalness: 0, transparent: !milk, opacity: milk ? 1 : 0.9, envMapIntensity: 0.8 };
    this.mat = new THREE.MeshStandardMaterial(Object.assign({}, clip, base, { side: THREE.FrontSide, roughness: 0.4 }));
    if (milk) this.mat.color.set(0xf2e6cc);
    this.capMat = new THREE.MeshStandardMaterial(Object.assign({ side: THREE.DoubleSide }, base)); this.capMat.color.copy(this.mat.color);
    mesh.material = this.mat; mesh.castShadow = false;
    mesh.renderOrder = 1;
    this.cap = new THREE.Mesh(new THREE.CircleGeometry(1, 56).rotateX(-Math.PI / 2), this.capMat);
    this.cap.renderOrder = 2;
    this.cap.receiveShadow = true;
    mesh.parent.add(this.cap);
  }
  radius(y) {
    const p = this.prof;
    for (let i = 0; i < p.length - 1; i++) if (y >= p[i][1] && y <= p[i + 1][1]) return lerp(p[i][0], p[i + 1][0], (y - p[i][1]) / Math.max(1e-9, p[i + 1][1] - p[i][1]));
    return y < this.y0 ? p[0][0] : p[p.length - 1][0];
  }
  at(k) { return lerp(this.y0, this.y1, clamp(k, 0, 1)); }
  // 裝了 v cc 時的高度
  yFor(v) {
    const t = this.vol; if (v <= 0) return this.y0;
    for (let i = 1; i < t.length; i++) if (t[i][0] >= v) return lerp(t[i - 1][1], t[i][1], (v - t[i - 1][0]) / (t[i][0] - t[i - 1][0]));
    return this.y1;
  }
  // 顯示 [lo, hi] 這段（世界座標 y，模型不縮放所以等於本地座標）
  set(hi, lo, color, opacity) {
    lo = lo == null ? this.y0 - 1 : lo;
    const on = hi > Math.max(lo, this.y0) + 1e-4;
    this.mesh.visible = on; if (this.cap) this.cap.visible = on;
    if (!on) return;
    this.top.constant = hi; this.bot.constant = -lo;
    if (this.cap) { this.cap.position.y = hi; const r = this.radius(hi); this.cap.scale.set(r, 1, r); }
    if (color) { this.mat.color.copy(color); if (this.capMat) this.capMat.color.copy(color); }
    if (opacity != null && this.capMat) { this.mat.opacity = opacity; this.capMat.opacity = Math.min(1, opacity + 0.04); }
  }
}

class Stage3D {
  constructor() {
    this.ready = false; this.failed = false;
    this.types = Object.keys(RIGS);
    this.kit = {}; this.cur = null; this.view = 'brew';
    this.frameTimes = []; this.low = false; this.cutOn = true; this.lensOn = true;
    this.grindP = 0; this.grinding = false; this.wake = 0;
  }

  init(container) {
    if (!webglOK() || !window.BREWER_GLB || !C3 || typeof DecompressionStream === 'undefined') { this.failed = true; return Promise.resolve(false); }
    this.el = container;
    this.low = matchMedia('(pointer: coarse)').matches || (navigator.hardwareConcurrency || 8) <= 4;
    const R = this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
    R.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    R.localClippingEnabled = true; R.autoClear = false;
    R.shadowMap.enabled = true; R.shadowMap.type = THREE.PCFSoftShadowMap;
    R.toneMapping = THREE.NeutralToneMapping; R.toneMappingExposure = 1.0;
    container.prepend(R.domElement);
    const pm = new THREE.PMREMGenerator(R); this.env = pm.fromScene(new RoomEnvironment(), 0.04).texture; pm.dispose();

    const S = this.scene = new THREE.Scene(); S.environment = this.env; S.environmentIntensity = 0.32;
    S.add(new THREE.HemisphereLight(0xfff4e6, 0x6a4c3a, 0.85));
    const key = this.keyLight = new THREE.DirectionalLight(0xfff1df, 2.5);
    key.position.set(-0.45, 0.9, 0.5); key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024); key.shadow.radius = 4; key.shadow.bias = -0.0005; key.shadow.normalBias = 0.0006;
    Object.assign(key.shadow.camera, { left: -0.32, right: 0.32, top: 0.42, bottom: -0.3, near: 0.1, far: 2 });
    S.add(key, key.target);
    const rim = new THREE.DirectionalLight(0xdfeeff, 0.8); rim.position.set(0.4, 0.5, -0.6); S.add(rim);

    this.camera = new THREE.PerspectiveCamera(26, 1, 0.01, 10);
    const C = this.controls = new OrbitControls(this.camera, R.domElement);
    C.enableZoom = false; C.enablePan = false; C.enableDamping = true; C.dampingFactor = 0.08;
    C.minPolarAngle = 0.35; C.maxPolarAngle = 1.5;
    R.domElement.style.touchAction = 'pan-y';   // 手機上下滑仍能捲動頁面，左右拖曳才轉器具
    this.idleSince = 0; this.dragging = false;
    C.addEventListener('start', () => { this.dragging = true; this.poke(); });
    C.addEventListener('end', () => { this.dragging = false; this.idleSince = performance.now(); this.poke(4000); });
    R.domElement.addEventListener('webglcontextlost', () => { this.failed = true; window.dispatchEvent(new CustomEvent('stage3d', { detail: { lost: true } })); });

    // 剖面：兩片平面的交集就是要切掉的扇形
    const [a, b] = WEDGE;
    this.cutPlanes = [new THREE.Plane(new THREE.Vector3(-Math.cos(a), 0, Math.sin(a)), 0), new THREE.Plane(new THREE.Vector3(Math.cos(b), 0, -Math.sin(b)), 0)];

    new ResizeObserver(() => this.resize()).observe(container);
    this.visible = true;
    new IntersectionObserver(es => { this.visible = es[es.length - 1].isIntersecting; this.poke(); }).observe(container);

    return modelBuffer().then(buf => new Promise((ok, no) => new GLTFLoader().parse(buf, '', ok, no)))
      .then(gltf => { this.setup(gltf.scene); return true; })
      .catch(err => { console.warn('3D 模型載入失敗', err); this.failed = true; return false; });
  }

  shellMaterial(src) {
    const m = src.clone(); m.side = THREE.DoubleSide;
    Object.assign(m, { clippingPlanes: this.cutPlanes, clipIntersection: true, clipShadows: true });
    // 切面：看得到背面的地方就是被切開的實心部分，塗成單一亮色
    m.onBeforeCompile = sh => { sh.fragmentShader = sh.fragmentShader.replace('#include <opaque_fragment>', 'if (!gl_FrontFacing) outgoingLight = mix(diffuseColor.rgb, vec3(1.), .35) * .8;\n#include <opaque_fragment>'); };
    m.customProgramCacheKey = () => 'shell';
    this.shells.push(m); return m;
  }

  setup(root) {
    const glass = C3.glassMaterial(THREE.FrontSide);  // 單面：玻璃有內外兩層，雙面會疊四層變霧白
    const flame = new THREE.MeshBasicMaterial({ color: 0xffa040, transparent: true, opacity: 0.9 });
    this.shells = []; const shellOf = {};
    this.bedU = [];
    root.traverse(o => {
      if (!o.isMesh) return;
      const role = o.userData.role;
      if (role === 'glass') { o.material = glass; o.renderOrder = 4; return; }
      if (role === 'flame') { o.material = flame; return; }
      if (role === 'fill') { o.castShadow = false; return; }
      if (role === 'shell') o.material = shellOf[o.material.name] || (shellOf[o.material.name] = this.shellMaterial(o.material));
      o.castShadow = o.receiveShadow = true;
      if (o.material.name === 'water') { o.material.transparent = true; o.material.opacity = 0.7; }
    });
    this.scene.add(root);
    const byName = n => root.getObjectByName(n);
    this.counter = byName('P_counter'); this.counter.scale.set(1.4, 1, 1.4);
    this.counter.traverse(o => { if (o.isMesh) o.material.color.set(0x7c5338); });
    this.kettle = byName('P_kettle');
    this.kettleTip = byName('kettle_tip');
    const bedMat = clip => { const m = C3.grainMaterial({ cell: 0.0011, bump: 0.0007, pores: false, mat: clip }); this.bedU.push(m); return m; };
    for (const t of this.types) {
      const g = byName('B_' + t);
      if (!g) continue;
      const kit = { root: g, fills: {}, anchors: {}, parts: {}, flames: [] };
      g.updateMatrixWorld(true);
      // 器具本身的範圍（取景用，不含液面圓盤等動態物件）
      kit.box = new THREE.Box3().setFromObject(g);
      const meshes = []; g.traverse(o => meshes.push(o));
      meshes.forEach(o => {
        const role = o.userData.role, key = o.userData.key;
        if (role === 'fill' && o.isMesh) kit.fills[key] = new Fill(o, bedMat);
        if (role === 'anchor') kit.anchors[key] = o.position.clone();
        if (role === 'part') { kit.parts[key] = o; o.userData.home = o.position.clone(); if (key === 'valve') o.children[0].material = o.children[0].material.clone(); }
        if (role === 'flame') kit.flames.push(o);
        if (role === 'crust') { kit.crust = o; o.visible = false; }
        if (role === 'foam') kit.foam = o;
      });
      g.visible = false;
      this.kit[t] = kit;
    }
    this.types = this.types.filter(t => this.kit[t]);
    this.dynamics();
    this.macro = new C3.Macro(this.env, this.low);
    this.grinder = new C3.Grinder(this.env, this.low, this.cutPlanes);
    this.lensSetup();
    this.cam = {};   // 每個場景各自的取景
    this.ready = true;
    this.loop = this.loop.bind(this);
    this.resize();
    requestAnimationFrame(this.loop);
  }

  // 動態小物：水流、滴落、氣泡、蒸氣、攪拌棒，以及粉層表面的顆粒
  dynamics() {
    const S = this.scene;
    const waterMat = new THREE.MeshStandardMaterial({ color: 0xcfeaf5, roughness: 0.05, transparent: true, opacity: 0.72, envMapIntensity: 1.6 });
    this.dripMat = new THREE.MeshStandardMaterial({ roughness: 0.12, transparent: true, opacity: 0.94 });
    this.stream = new THREE.Mesh(new THREE.BufferGeometry(), waterMat);
    this.dripCol = new THREE.Mesh(new THREE.CylinderGeometry(1, 0.7, 1, 12).translate(0, -0.5, 0), this.dripMat);
    const drop = new THREE.SphereGeometry(0.0021, 12, 10); { const p = drop.attributes.position; for (let i = 0; i < p.count; i++) if (p.getY(i) > 0) p.setY(i, p.getY(i) * 1.7); drop.computeVertexNormals(); }
    this.drops = [0, 1, 2].map(() => new THREE.Mesh(drop, this.dripMat));
    this.wdrops = [0, 1].map(() => new THREE.Mesh(drop, waterMat));
    this.nBub = 46;
    this.bubbles = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 12, 9), new THREE.MeshStandardMaterial({ color: 0xe2c39c, roughness: 0.12, transparent: true, opacity: 0.6, depthWrite: false }), this.nBub);
    this.bubbles.frustumCulled = false; this.bubbles.renderOrder = 3;
    this.stick = new THREE.Mesh(new THREE.CapsuleGeometry(0.0028, 0.15, 4, 10).translate(0, 0.075, 0), new THREE.MeshStandardMaterial({ color: 0xc9925c, roughness: 0.8 })); this.stick.castShadow = true;
    const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d'), gr = x.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, 'rgba(255,255,255,.5)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); x.fillStyle = gr; x.fillRect(0, 0, 64, 64);
    const st = new THREE.CanvasTexture(c);
    this.steam = Array.from({ length: 9 }, () => { const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: st, transparent: true, depthWrite: false, opacity: 0 })); s.renderOrder = 6; S.add(s); return s; });
    this.topMat = C3.grainMaterial({ cell: 0.0011, bump: 0.0007, pores: false, mat: { side: THREE.DoubleSide } }); this.bedU.push(this.topMat);
    this.bedTop = new C3.BedTop(this.topMat);
    this.grainMat = C3.grainMaterial({ cell: 0.0004, bump: 0.0002, pores: true });
    this.nG = this.low ? 1100 : 2600; this.nW = this.low ? 160 : 420; this.nS = this.low ? 160 : 420;
    this.gTop = new C3.Grains(this.nG, this.grainMat, { details: this.low ? [0] : [0, 1], variants: 3, flat: 0.75, seed: 41 });
    this.gWall = new C3.Grains(this.nW, this.grainMat, { details: [0], variants: 3, flat: 0.7, seed: 43 });
    this.gSink = new C3.Grains(this.nS, this.grainMat, { details: [0], variants: 3, flat: 0.8, seed: 47 });
    this.gTop.shadows(true, true); this.gWall.shadows(false, true); this.gSink.shadows(false, false);
    S.add(this.stream, this.dripCol, ...this.drops, ...this.wdrops, this.bubbles, this.stick, this.bedTop.mesh, this.gTop.group, this.gWall.group, this.gSink.group);
    this.kettleTilt = 0; this.kettleLift = 0; this.dome = 0; this.crater = 0; this.craterAt = new THREE.Vector2(); this.swirl = 0;
    const r = window.PSD.rng(5); this.seed = Float32Array.from({ length: this.nG * 3 }, r);
  }

  // 沖煮的粉換了：重新抽樣顆粒大小與顏色
  setGrounds(g) {
    if (!g) return;
    this.g = g;                       // 烘焙後天數（CO₂）會變，但粉粒本身不用重做
    if (this.gKey === g.key) return;
    this.gKey = g.key;
    const P = window.PSD, m = P.model(g), rnd = P.rng(7), base = C3.groundColor(g.color), col = new THREE.Color(), chaff = C3.chaffRatio(g);
    // 沖煮檯鏡頭較遠，顆粒放大約 1.6 倍（真實比例看粉粒特寫）
    const sz = () => clamp(P.sample(m, rnd) * 1.6e-6, 0.00035, 0.0026);
    this.sTop = Float32Array.from({ length: this.nG }, sz); this.sWall = Float32Array.from({ length: this.nW }, () => Math.min(0.0011, sz())); this.sSink = Float32Array.from({ length: this.nS }, () => Math.min(0.0014, sz()));
    for (let i = 0; i < this.nG; i++) this.gTop.color(i, rnd() < chaff ? C3.CHAFF : C3.grainColor(base, rnd, col));
    for (let i = 0; i < this.nW; i++) this.gWall.color(i, C3.grainColor(base, rnd, col));
    for (let i = 0; i < this.nS; i++) this.gSink.color(i, C3.grainColor(base, rnd, col));
    [this.gTop, this.gWall, this.gSink].forEach(x => x.flush(true));
    const cell = clamp(g.dMean * 1.5e-6, 0.0006, 0.0022);
    this.bedU.forEach(x => { x.color.copy(base).multiplyScalar(0.95); x.userData.u.uCell.value = 1 / cell; });
    this.macroStale = this.grindStale = true;
    this.poke();
  }

  lensSetup() {
    this.lens = { rt: new THREE.WebGLRenderTarget(320, 320, { samples: 4 }), cam: new THREE.PerspectiveCamera(24, 1, 1, 120) };
    this.lens.cam.position.set(4.5, 15.5, 11); this.lens.cam.lookAt(0, 1.4, 0);
    const o = this.over = new THREE.Scene(); this.overCam = new THREE.OrthographicCamera(0, 1, 1, 0, -1, 1);
    const disc = new THREE.Mesh(new THREE.CircleGeometry(1, 72), new THREE.MeshBasicMaterial({ map: this.lens.rt.texture, depthTest: false }));
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.985, 1.075, 72), new THREE.MeshBasicMaterial({ color: 0xd9a35a, depthTest: false, toneMapped: false }));
    this.lensGroup = new THREE.Group(); this.lensGroup.add(disc, ring); o.add(this.lensGroup);
  }

  resize() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    if (!w || !h) return;
    this.w = w; this.h = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
    if (this.overCam) {
      this.overCam.right = w; this.overCam.top = h; this.overCam.updateProjectionMatrix();
      const r = clamp(w * 0.135, 38, 62); this.lensGroup.scale.setScalar(r); this.lensGroup.position.set(r + 10, h - r - 10, 0);
      this.el.style.setProperty('--lens', Math.round(r * 2 + 6) + 'px');
      const px = Math.round(r * 2 * this.renderer.getPixelRatio()); this.lens.rt.setSize(px, px);
    }
    this.cam = {}; if (this.ready) this.frame(true);
    this.poke();
  }

  poke(ms) { this.wake = Math.max(this.wake, performance.now() + (ms || 1200)); }

  /* ---------- 取景：把範圍框剛好放進畫面 ---------- */
  fit(box, theta, phi, fill) {
    const c = this.camera, t = box.getCenter(new THREE.Vector3()), dir = new THREE.Vector3().setFromSphericalCoords(1, phi, theta);
    const pts = []; for (let i = 0; i < 8; i++) pts.push(new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z));
    let d = box.getSize(new THREE.Vector3()).length() * 2.4; const v = new THREE.Vector3(), up = new THREE.Vector3(), rt = new THREE.Vector3();
    for (let k = 0; k < 6; k++) {
      c.position.copy(t).addScaledVector(dir, d); c.lookAt(t); c.updateMatrixWorld(true);
      let x0 = 9, x1 = -9, y0 = 9, y1 = -9;
      pts.forEach(p => { v.copy(p).project(c); x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y); });
      const half = d * Math.tan(THREE.MathUtils.degToRad(c.fov / 2));
      rt.setFromMatrixColumn(c.matrixWorld, 0); up.setFromMatrixColumn(c.matrixWorld, 1);
      t.addScaledVector(rt, (x0 + x1) / 2 * half * c.aspect).addScaledVector(up, (y0 + y1) / 2 * half);
      d *= Math.max(x1 - x0, y1 - y0) / 2 / fill;
    }
    return { target: t, dist: d, theta, phi };
  }
  frame(force) {
    const key = this.view === 'brew' ? 'brew:' + this.cur : this.view === 'grind' ? 'grind:' + (this.g && this.g.grinder) : 'macro';
    if (!force && this.frameKey === key) return;
    this.frameKey = key;
    if (this.view === 'brew' && !this.cur) return;
    const [th, ph] = VIEW[this.view], c = this.camera;
    const scale = this.view === 'brew' ? 1 : 100; c.near = 0.05 * scale; c.far = 6 * scale; c.updateProjectionMatrix();
    if (!this.cam[key]) {
      let box, fill = 0.94;
      if (this.view === 'brew') {
        const kit = this.kit[this.cur], rig = RIGS[this.cur]; box = kit.box.clone();
        if (rig.kettle) box.expandByPoint(new THREE.Vector3(kit.anchors.kettle.x * 0.62, kit.anchors.kettle.y + 0.055, 0));
        if (!rig.kettle) box.min.x -= (box.max.x - box.min.x) * 0.16;   // 左上角留給放大鏡
        box.min.y = -0.012;
      } else if (this.view === 'grind') {
        const bl = this.g && this.g.grinder === 'blade', cr = this.g && this.g.grinder === 'conical'; box = new THREE.Box3(new THREE.Vector3(-6, -0.8, -5), new THREE.Vector3(cr ? 8 : 6, bl ? 16 : cr ? 27 : 24, 5));
      } else { box = new THREE.Box3(new THREE.Vector3(-9.4, 0, -8), new THREE.Vector3(9.6, 1.2, 9.6)); fill = 1.02; }
      this.cam[key] = this.fit(box, th, ph, fill);
    }
    this.home = this.cam[key];
    this.controls.target.copy(this.home.target); this.setView(this.home.theta, this.home.phi);
  }
  setView(theta, phi) {
    this.camera.position.setFromSphericalCoords(this.home.dist, phi, theta).add(this.controls.target);
    this.camera.lookAt(this.controls.target);
    this.controls.update();
  }

  /* ---------- 對外介面 ---------- */
  setMode(v) { this.view = v; this.prepare(); this.frame(); this.poke(3000); }
  setCut(on) { this.cutOn = on; const far = on ? 0 : 1e4; this.cutPlanes.forEach(p => { p.constant = far; }); this.poke(); }
  setLens(on) { this.lensOn = on; this.poke(); }
  // 磨豆進度（0–1），run 表示馬達正在轉
  setGrind(p, run) { this.grindP = p; this.grinding = run; this.poke(); }
  prepare() {
    if (!this.g) return;
    if (this.view === 'grind' && this.grindStale) { this.grinder.build(this.g); this.grindStale = false; }
    if ((this.view === 'macro' || (this.view === 'brew' && this.lensOn)) && this.macroStale) { this.macro.build(this.g); this.macroStale = false; }
  }

  show(type) {
    if (this.cur === type) return;
    for (const t in this.kit) this.kit[t].root.visible = t === type;
    this.cur = type; this.gTop.shadows(RIGS[type].kind === 'perc', true);
    this.kettle.visible = !!RIGS[type].kettle;
    this.kettleLift = this.kettleTilt = this.dome = this.crater = 0;
    this.renderer.shadowMap.needsUpdate = true;
    this.keyLight.target.position.set(0, this.kit[type].box.max.y * 0.4, 0);
    if (this.kettle.visible) this.poseKettle(this.kit[type], 0, 0);
  }

  // lift 0：放在檯面右後方；1：舉到注水位置。tilt：前傾角（弧度）
  poseKettle(kit, lift, tilt) {
    const K = this.kettle, a = kit.anchors.kettle;
    const up = smooth(0, 0.55, lift), over = smooth(0.45, 1, lift);   // 先舉高再移到濾杯上方，壺嘴才不會穿過濾杯
    K.position.set(lerp(0.165, a.x, over), lerp(0, a.y, up), lerp(-0.07, a.z, over));
    K.rotation.set(0, lerp(-0.75, 0, over), tilt * over);
    K.updateMatrixWorld(true);
  }

  update(type, ds) {
    if (!this.ready || !this.types.includes(type)) return;
    this.show(type);
    this.ds = ds; this.setGrounds(ds.g); this.prepare(); this.frame();
    this.poke();
    const kit = this.kit[type], rig = RIGS[type], F = kit.fills, dose = ds.g.dose, wetK = ds.bedWet || 0;
    const swell = 1 + 0.12 * wetK;
    // sf：這一格的表面資訊，animate() 用
    const sf = this.sf = { bedTop: 0, liqTop: 0, cupTop: 0, float: 0, sink: 0, wallTop: 0, bed: null, wet: wetK };
    const cup = (cc, tds, op) => { if (!F.cup) return; const max = F.cup.cc * 0.92, tot = Math.min(ds.cupTotal || cc, max); const y = F.cup.yFor(cc / Math.max(1, ds.cupTotal || cc) * tot + (sf.cupBase || 0)); F.cup.set(cc > 0.3 ? y : -1, sf.cupLo, rgb(tds), op || 0.94); sf.cupTop = cc > 0.3 ? y : (sf.cupLo || F.cup.y0); };
    const bed = (cc, wet) => { const top = F.bed.yFor(Math.min(cc, F.bed.cc * 0.9)); F.bed.set(top, null); sf.bed = F.bed; sf.bedTop = top; const u = F.bed.mat.userData.u, v = this.topMat.userData.u; u.uTop.value = v.uTop.value = top; u.uDepth.value = v.uDepth.value = Math.max(0.002, top - F.bed.y0); u.uWet.value = v.uWet.value = wet; return top; };

    if (rig.kind === 'perc') {
      const vBed = dose * LOOSE * swell, k = rig.valve ? 1 : 0.8, top = bed(vBed, wetK), room = F.up.cc * 0.96 - vBed;
      const fit = Math.min(1, room / Math.max(1, ds.drainMax * k));
      sf.liqTop = Math.max(top, F.up.yFor(vBed + (ds.drain || 0) * k * fit)); if ((ds.drain || 0) < 0.6) sf.liqTop = top;
      sf.wallTop = Math.max(top, F.up.yFor(vBed + (ds.drainPeak || 0) * k * fit));
      F.up.set(sf.liqTop - top > 0.0008 ? sf.liqTop : -1, top, rgb((ds.slurryTds || 1) * 1.2 + 0.35), 0.74);
      sf.float = sf.liqTop > top + 0.001 ? (ds.bloom ? 0.55 : 0.3) : 0;
      if (rig.milk) { const ml = ds.milk ? 28 : 0; F.milk.set(ml ? F.milk.yFor(ml) : -1); sf.cupBase = ml; sf.cupLo = ml ? F.milk.yFor(ml) : null; }
      cup(ds.cupG, ds.tds);
      if (F.low) { const y = F.low.yFor(F.low.cc * 0.95 * clamp(ds.boilerFrac == null ? 1 : ds.boilerFrac, 0, 1)); F.low.set(y > F.low.y0 + 0.001 ? y : -1, null, new THREE.Color(0xa9d8ea), 0.62); }
      if (kit.parts.valve) { const v = kit.parts.valve; v.position.y = v.userData.home.y + (ds.valveOpen ? 0.004 : 0); v.children[0].material.color.set(ds.valveOpen ? 0x5fae74 : 0xc8452f); }
      if (kit.parts.plunger) kit.parts.plunger.position.y = top + 0.0005;
    } else if (rig.kind === 'steep') {
      const settle = type === 'jar' ? clamp((ds.settle || 0) * 3, 0, 1) : smooth(0, 0.9, ds.settle || 0), any = ds.fillFrac > 0.004;
      const vSet = dose * LOOSE * (any ? lerp(0.22, 0.88, ds.released ? 1 : settle) : 1), top = bed(vSet, any ? 1 : 0);
      const cap = F.brew.cc * 0.93, full = Math.min(cap, ds.waterG + dose * 0.75), vol = full * ds.fillFrac;
      const pr = clamp(ds.releaseProg || 0, 0, 1), aero = type === 'aero';
      let y = Math.max(top, F.brew.yFor(Math.max(vol, vSet * 0.6)));
      const P = kit.parts.plunger;
      if (P) {
        const hi = P.userData.home.y, rest = aero ? Math.min(hi, y + 0.004) : Math.min(hi, y + 0.006), wait = ds.pour || ds.fillFrac < 0.98 ? 1 : 0;
        this.plLift = this.plLift == null || ds.still ? wait : lerp(this.plLift, wait, 0.12);
        P.visible = this.plLift < 0.97 || !ds.kettleOn;
        const down = lerp(rest, top + (aero ? 0.0004 : 0.003), pr);
        P.position.y = lerp(down, hi + (aero ? 0.07 : 0), ds.released ? 0 : this.plLift);
        if (kit.parts.lid) { kit.parts.lid.visible = P.visible; }
        if (aero && ds.released) y = Math.max(top, Math.min(y, P.position.y));
      }
      sf.liqTop = any ? y : top;
      F.brew.set(any && y > top + 0.0006 ? y : -1, top, rgb((ds.slurryTds || 0.4) * 1.2 + 0.35), 0.8);
      sf.float = any ? (ds.released ? 0 : lerp(1, 0.05, settle)) : 0; sf.sink = any && !ds.released ? settle * (1 - settle) * 3.2 : 0;
      cup(ds.released ? ds.cupG : 0, ds.tds);
      sf.crustOnly = true;
    } else if (rig.kind === 'siphon') {
      const up = clamp(ds.upFrac || 0, 0, 1), down = clamp(ds.downFrac || 0, 0, 1), vB = dose * LOOSE * 0.9, vol = Math.min(F.up.cc * 0.9, ds.waterG + vB * 0.5) * up;
      const upTop = F.up.yFor(vol);
      F.up.set(up > 0.01 ? upTop : -1, null, rgb((ds.slurryTds || 0.6) * 1.2 + 0.3), 0.82);
      const lowK = ds.released ? down : 1 - up;
      F.low.set(lowK > 0.005 ? F.low.at(lowK * rig.lowMax) : -1, null, ds.released ? rgb(ds.tds) : new THREE.Color(0xa9d8ea), ds.released ? 0.92 : 0.6);
      // 粉：浸泡時浮在上層，下降後留在濾布上堆成小丘
      const moundTop = F.up.yFor(vB); sf.bed = F.up; sf.noTop = true; sf.bedTop = ds.released && down > 0.5 ? moundTop : F.up.y0 + 0.002; sf.liqTop = Math.max(upTop, sf.bedTop);
      sf.float = up > 0.02 ? (ds.released ? up : 1) : 0; sf.sink = up > 0.3 && !ds.released ? 0.8 : 0;
      if (up <= 0.5 && ds.released) { sf.pile = (moundTop - F.up.y0) * 1.7; sf.noTop = false; sf.bedTop = F.up.y0 + 0.0008; }
      this.topMat.userData.u.uDepth.value = 0; this.topMat.userData.u.uWet.value = 1;
      kit.flames.forEach(f => { f.visible = !ds.released; });
    } else if (rig.kind === 'espresso') {
      bed(dose * 1.9, wetK * 1.1); sf.liqTop = sf.bedTop;
      cup(ds.cupG, 9);
      const h = clamp(ds.cupG / 36, 0, 1) * 0.005; kit.foam.visible = h > 0.0004;
      if (kit.foam.visible) { const r = F.cup.radius(sf.cupTop) / 0.01; kit.foam.scale.set(r, h / 0.01, r); kit.foam.position.y = sf.cupTop - h * 0.4; }
      kit.parts.needle.rotation.z = kit.parts.needle.rotation.y = 0; this.needle = (210 - clamp(ds.pressure || 0, 0, 12) / 12 * 240) * Math.PI / 180;
    } else if (rig.kind === 'moka') {
      bed(dose * 2.2, wetK); sf.liqTop = sf.bedTop;
      const w = F.low.yFor(F.low.cc * 0.86 * clamp(ds.boilerFrac == null ? 1 : ds.boilerFrac, 0, 1)); F.low.set(w > F.low.y0 + 0.001 ? w : -1, null, new THREE.Color(0xa9d8ea), 0.7);
      cup(ds.cupG, ds.tds);
      kit.flames.forEach(f => { f.visible = !ds.done; });
    } else if (rig.kind === 'cezve') {
      const foam = clamp(((ds.T || 25) - 70) / 27, 0, 1) * (ds.done ? 0.35 : 1), vol = (ds.waterG + dose * 0.8) * (ds.done ? 0.12 : 1);
      const y = F.brew.yFor(Math.min(F.brew.cc * 0.72, vol) * (1 + 0.1 * foam)); F.brew.set(y, null, rgb(ds.done ? 2.8 : lerp(1.2, 2.8, clamp((ds.T - 25) / 60, 0, 1))), 0.95);
      const h = 0.0015 + foam * 0.013, yT = Math.min(F.brew.y1 - 0.001, y + h), r = F.brew.radius(lerp(y, yT, 0.4)) / 0.01; kit.foam.scale.set(r, (yT - y) / 0.01, r); kit.foam.position.y = y - 0.0004;
      sf.bed = F.brew; sf.noTop = true; sf.bedTop = sf.liqTop = yT; sf.float = 1; sf.few = clamp(1 - foam * 1.6, 0, 1) * 0.8 + 0.05; sf.steamAt = yT;
      cup(ds.done ? ds.cupG : 0, ds.tds);
    }
    sf.steamAt = sf.steamAt || (sf.liqTop > sf.bedTop + 0.002 ? sf.liqTop : sf.cupTop);
    const lab = ds.label || ''; if (this.label !== lab) { this.label = lab; const n = this.el.querySelector('.s3-note'); if (n) { n.textContent = lab; n.hidden = !lab; } }
  }

  /* ---------- 粉層：表面起伏與每一顆粉 ---------- */
  animateBed(now, dt) {
    const sf = this.sf, ds = this.ds, F = sf.bed, g = this.g;
    const has = !!F; this.bedTop.mesh.visible = has && !sf.noTop; this.gTop.group.visible = has;
    this.gWall.group.visible = has && sf.wallTop > sf.bedTop + 0.004; this.gSink.group.visible = sf.sink > 0.02;
    if (!has) return;
    const R = sf.pile ? F.radius(F.y0 + sf.pile * 0.55) * 0.95 : F.radius(sf.bedTop), perc = !!sf.wallTop, under = sf.liqTop > sf.bedTop + 0.001, k = 1 - Math.exp(-dt * 5);
    // 悶蒸膨脹：越新鮮、越深焙，CO₂ 越多，鼓得越高
    const gas = clamp((g.co2 || 0) / 0.35, 0, 1), bloom = ds.bloom && ds.bloomK > 0 ? Math.sin(Math.PI * Math.pow(clamp(ds.bloomK, 0, 1), 0.6)) : 0;
    this.dome = lerp(this.dome, perc ? R * (0.05 + 0.42 * gas) * bloom : 0, ds.end ? 1 : k);
    const pourIn = perc && ds.pour ? clamp((ds.rate || 0) / 6, 0.25, 1.2) * (ds.style === 'melodrip' ? 0.15 : ds.style === 'center' ? 1.25 : 0.8) : 0;
    this.crater = lerp(this.crater, pourIn, ds.end ? 0 : pourIn > this.crater ? k : k * 0.25);
    if (this.pourAt) this.craterAt.lerp(this.pourAt, 0.25);
    const fin = perc && ds.end ? 1 : 0, dish = fin * R * (ds.style === 'center' ? 0.24 : 0.1), cw = R * 0.32, cd = Math.min(R * 0.3, sf.bedTop - F.y0) * this.crater, cx = this.craterAt.x, cz = this.craterAt.y;
    const h = (rf, th) => {
      if (sf.pile) return sf.pile * (1 - Math.pow(rf, 1.6)) + rf * 0.012 * Math.min(1, R / 0.03) + 0.0005 * Math.sin(th * 5 + rf * 9);
      const x = rf * R * Math.cos(th) - cx, z = rf * R * Math.sin(th) - cz, q = (x * x + z * z) / (cw * cw), rr = 1 - rf * rf;
      return this.dome * rr - dish * rr + cd * (0.35 * Math.exp(-Math.pow(Math.sqrt(q) - 1.35, 2) * 4) - Math.exp(-q)) * Math.min(1, rr * 2.2) + 0.0004 * Math.sin(rf * 17 + th * 3) * Math.sin(th * 7 + rf * 5) * Math.min(1, rr * 4);
    };
    if (!sf.noTop) this.bedTop.shape(R, sf.bedTop, h);
    this.grainMat.userData.u.uWet.value = smooth(0, 0.35, sf.wet || (sf.noTop || sf.pile ? 1 : 0)) * (sf.crustOnly && sf.liqTop > sf.bedTop ? 0.85 : 1);
    this.swirl += dt * (ds.pour && ds.style !== 'center' && ds.style !== 'melodrip' ? 1.5 : ds.stir ? 4 : 0.12) * (under ? 1 : 0);
    const RL = F.radius(sf.liqTop) * 0.97, N = this.nG, sd = this.seed, few = sf.few == null ? 1 : sf.few, bob = under || sf.noTop ? 1 : 0;
    for (let i = 0; i < N; i++) {
      const a = sd[i * 3], b = sd[i * 3 + 1], s = this.sTop[i], rf = Math.sqrt((i + 0.5) / N), th = i * GOLDEN + b * 0.3;
      if (a < sf.float) {
        if (b > few) { this.gTop.put(i, 0, -9, 0, 0); continue; }
        const w = th + this.swirl * (1.25 - rf * 0.6), rr = rf * RL; this.gTop.put(i, rr * Math.cos(w), sf.liqTop + s * 0.12 + bob * 0.0004 * Math.sin(now / 260 + i), rr * Math.sin(w), s);
      } else if (sf.noTop) {
        this.gTop.put(i, 0, -9, 0, 0);
      } else {
        const rr = Math.min(rf, 0.985), y = sf.bedTop + h(rr, th) + s * 0.1; const jig = this.crater > 0.05 && ds.pour ? Math.exp(-((rr * R * Math.cos(th) - cx) ** 2 + (rr * R * Math.sin(th) - cz) ** 2) / (cw * cw)) * 0.0022 * Math.abs(Math.sin(now / 70 + i)) : 0;
        this.gTop.put(i, rr * R * Math.cos(th), y + jig, rr * R * Math.sin(th), s);
      }
    }
    this.gTop.flush();
    // 水退下後黏在濾紙壁上的細粉
    if (this.gWall.group.visible) {
      const lo = Math.max(sf.bedTop, sf.liqTop), span = sf.wallTop - sf.bedTop;
      for (let i = 0; i < this.nW; i++) { const u = Math.pow(sd[i * 3], 1.5), y = sf.bedTop + u * span; if (y < lo + 0.0006) { this.gWall.put(i, 0, -9, 0, 0); continue; } const r = F.radius(y) + 0.0002, th = i * GOLDEN; this.gWall.put(i, r * Math.cos(th), y, r * Math.sin(th), this.sWall[i]); }
      this.gWall.flush();
    }
    // 浸泡中慢慢下沉的粉
    if (this.gSink.group.visible) {
      const n = this.nS * clamp(sf.sink, 0, 1), span = Math.max(0.001, sf.liqTop - sf.bedTop);
      for (let i = 0; i < this.nS; i++) {
        if (i > n) { this.gSink.put(i, 0, -9, 0, 0); continue; }
        const ph = (sd[i * 3] + now / (5200 + 5000 * sd[i * 3 + 1])) % 1, y = sf.liqTop - ph * span, r = F.radius(y) * Math.sqrt(sd[i * 3 + 2]) * 0.985, th = i * GOLDEN + this.swirl + 0.5 * Math.sin(now / 1500 + i);
        this.gSink.put(i, r * Math.cos(th), y, r * Math.sin(th), this.sSink[i]);
      }
      this.gSink.flush();
    }
  }

  // 每一格：手沖壺動作、水流、滴落、氣泡、火焰、蒸氣
  animate(now, dt) {
    const ds = this.ds, type = this.cur;
    if (!ds || !type) return;
    const kit = this.kit[type], rig = RIGS[type], S = this.sf, t = now / 1000, F = kit.fills;
    this.pourAt = null; this.stream.visible = false;
    const ease = 1 - Math.exp(-dt * 8);
    if (rig.kettle) {
      this.kettleLift = lerp(this.kettleLift, ds.kettleOn ? 1 : 0, ds.end ? 1 : ease);
      this.kettleTilt = lerp(this.kettleTilt, ds.pour ? 0.36 + clamp(ds.rate || 0, 0, 8) * 0.012 : 0, ds.end ? 1 : ease);
      this.poseKettle(kit, this.kettleLift, this.kettleTilt);
      if (ds.pour) {
        const tip = this.kettleTip.getWorldPosition(new THREE.Vector3()), st = ds.style, R = (S.bed || F.brew).radius(S.liqTop);
        const A = st === 'center' || st === 'melodrip' ? 0 : st === 'stir' ? R * 0.2 : R * 0.46, y = S.liqTop > S.bedTop + 0.001 ? S.liqTop : S.bedTop - 0.002 * this.crater;
        const end = new THREE.Vector3(A * Math.sin(t * 3.2), y, st === 'spiral' || !st ? A * Math.cos(t * 3.2) : 0); this.pourAt = new THREE.Vector2(end.x, end.z);
        if (this.kettleLift > 0.85) {
          const ctrl = new THREE.Vector3(lerp(tip.x, end.x, 0.6), lerp(tip.y, end.y, 0.12), lerp(tip.z, end.z, 0.6)), w = clamp(1.2 + (ds.rate || 0) * 0.35, 1.2, 4.5) * 0.00055;
          this.stream.geometry.dispose(); this.stream.geometry = new THREE.TubeGeometry(new THREE.QuadraticBezierCurve3(tip, ctrl, end), 18, w, 8, false); this.stream.visible = true;
        }
      }
    }
    this.animateBed(now, dt);
    // 滴落：流量大就是一條線，小就是水滴
    const A = kit.anchors, flow = ds.flow && A.drip && S.cupTop < A.drip.y && type !== 'moka';
    this.dripMat.color.copy(rgb(type === 'espresso' ? (ds.instTds || 9) * 0.55 : (ds.tds || 1.3) + 1.2));
    const col = flow && (ds.flowRate > 1.8 || type === 'espresso'); this.dripCol.visible = !!col;
    if (col) { const r = (type === 'espresso' ? clamp(0.5 + ds.flowRate * 0.45, 0.6, 1.8) : clamp(ds.flowRate * 0.35, 0.5, 2)) * 0.001 * (1 + 0.08 * Math.sin(now / 60)); this.dripCol.position.copy(A.drip); this.dripCol.scale.set(r, A.drip.y - S.cupTop, r); }
    this.drops.forEach((d, i) => { d.visible = !!(flow && !col); if (d.visible) { const ph = (t * 1.6 + i / 3) % 1; d.position.set(A.drip.x, lerp(A.drip.y, S.cupTop, ph * ph), A.drip.z); } });
    this.wdrops.forEach((d, i) => { d.visible = !!(rig.drip0 && ds.pour); if (d.visible) { const ph = (t * 1.1 + i / 2) % 1; d.position.set(0, lerp(A.drip0.y, S.liqTop, ph * ph), 0); } });
    // 氣泡：悶蒸排氣、摩卡壺出液、土耳其咖啡起泡
    const m4 = new THREE.Matrix4(), gas = clamp((this.g.co2 || 0) / 0.3, 0.12, 1);
    let nb = 0, br = 0, by = 0, bs = 1;
    if (ds.bloom && S.bed && rig.kind === 'perc') { nb = this.nBub * gas; br = S.bed.radius(S.bedTop) * 0.86; by = S.liqTop; }
    else if (type === 'moka' && ds.flow) { nb = ds.sputter ? 40 : 12; br = 0.008; by = 0.163; bs = ds.sputter ? 1.3 : 0.8; }
    else if (type === 'cezve' && ds.heating && ds.T > 80) { nb = 40; br = F.brew.radius(S.liqTop) * 0.9; by = S.liqTop; }
    this.bubbles.visible = nb > 0;
    if (nb) {
      for (let i = 0; i < this.nBub; i++) {
        const ph = (t * (0.5 + (i % 4) * 0.12) + i * 0.317) % 1, a = i * GOLDEN + (type === 'moka' ? 0 : t * 0.15), r = br * Math.sqrt(((i * 0.618) % 1)), s = i < nb ? (0.0009 + (i % 5) * 0.0005) * Math.sin(Math.PI * ph) * bs : 0;
        const y = type === 'moka' ? by - ph * 0.02 + (ds.sputter ? 0.02 * Math.sin(Math.PI * ph) : 0) : by + (S.bedTop === by ? this.dome * (1 - (r / br) ** 2) : 0), rr = type === 'moka' ? br + ph * 0.018 : r;
        m4.makeScale(s, s * 0.8, s).setPosition(rr * Math.cos(a), y, rr * Math.sin(a)); this.bubbles.setMatrixAt(i, m4);
      }
      this.bubbles.instanceMatrix.needsUpdate = true;
      if (type === 'moka') this.bubbles.material.color.copy(rgb(ds.sputter ? 1 : 3)); else this.bubbles.material.color.set(0xe2c39c);
    }
    // 攪拌棒
    this.stick.visible = !!ds.stir && (rig.kind === 'steep' || rig.kind === 'siphon' || rig.valve) && type !== 'jar';
    if (this.stick.visible) { const B = S.bed || F.brew, r = B.radius(S.liqTop) * 0.45, a = t * 6; this.stick.position.set(r * Math.cos(a), lerp(S.bedTop, S.liqTop, 0.35), r * Math.sin(a)); this.stick.rotation.set(0.12 * Math.sin(a), 0, -0.12 * Math.cos(a)); }
    kit.flames.forEach((f, i) => { if (!f.visible) return; const h = ({ low: 0.6, med: 1, high: 1.6 }[ds.heat] || 1) * (1 + 0.12 * Math.sin(now / 70 + i) + 0.06 * Math.sin(now / 23 + i * 2)); f.scale.set(1 / Math.sqrt(h), h, 1 / Math.sqrt(h)); });
    if (kit.parts.needle) { this.nd = lerp(this.nd == null ? this.needle : this.nd, this.needle, ds.end ? 1 : ease); kit.parts.needle.quaternion.setFromAxisAngle(this.zAxis || (this.zAxis = new THREE.Vector3(0, 1, 0)), this.nd); }
    // 蒸氣
    const hot = clamp(((ds.T || 25) - 55) / 40, 0, 1) * (type === 'jar' || type === 'tower' ? 0 : 1);
    this.steam.forEach((s, i) => { s.visible = hot > 0.05 && S.steamAt > 0 && type !== 'espresso'; if (!s.visible) return; const ph = (t * 0.16 + i / 9) % 1, sc = 0.03 + ph * 0.06; s.position.set(0.018 * Math.sin(i * 2.4 + ph * 3), S.steamAt + 0.005 + ph * 0.1, 0.018 * Math.cos(i * 1.7 + ph * 2)); s.scale.set(sc, sc * 1.3, 1); s.material.opacity = hot * 0.2 * Math.sin(Math.PI * ph); });
  }

  settleView(now) {
    // 放開 6 秒後慢慢轉回預設角度
    if (this.dragging || !this.idleSince || now - this.idleSince < 6000) return;
    const s = new THREE.Spherical().setFromVector3(this.camera.position.clone().sub(this.controls.target)), H = this.home;
    let dt = H.theta - s.theta; dt = Math.atan2(Math.sin(dt), Math.cos(dt)); const dp = H.phi - s.phi;
    this.poke();
    if (Math.abs(dt) + Math.abs(dp) < 0.002) this.idleSince = 0; else this.setView(s.theta + dt * 0.05, s.phi + dp * 0.05);
  }

  loop(now) {
    requestAnimationFrame(this.loop);
    if (!this.visible || document.hidden || this.failed || !this.cur || this.el.offsetParent === null) { this.last = 0; return; }
    // 沒有動作時降到約 12 fps（只剩蒸氣），省電
    const busy = now < this.wake || this.dragging || this.idleSince;
    if (!busy && this.last && now - this.last < 80) return;
    const gap = this.last ? now - this.last : 16; if (busy && this.busy && this.last) this.watchSpeed(gap);
    this.busy = busy; this.last = now;
    this.render(now, Math.min(0.1, gap / 1000));
  }
  render(now, dt) {
    const R = this.renderer, view = this.view, ds = this.ds;
    this.settleView(now); this.controls.update();
    if (view === 'brew') {
      this.animate(now, dt);
      const lens = this.lensOn && !this.low2;
      if (lens) {
        this.macro.props.visible = false; this.macro.state({ wet: ds.bedWet > 0 || ds.fillFrac > 0.01 && RIGS[this.cur].kind === 'steep' ? smooth(0, 0.6, Math.max(ds.bedWet, RIGS[this.cur].kind === 'steep' ? 1 : 0)) : 0, level: this.sf.liqTop > this.sf.bedTop + 0.001 && RIGS[this.cur].kind !== 'cezve' ? clamp((this.sf.liqTop - this.sf.bedTop) / 0.03, 0.08, 1) : 0, gas: ds.bloom && RIGS[this.cur].kind === 'perc' ? clamp(this.g.co2 / 0.3, 0.1, 1) : 0, liquid: rgb((ds.slurryTds || 0.8) * 1.2 + 0.4) }, now);
        R.setRenderTarget(this.lens.rt); R.setClearColor(0x2a1c14, 1); R.clear(); R.render(this.macro.scene, this.lens.cam); R.setRenderTarget(null); R.setClearColor(0, 0);
      }
      R.clear(); R.render(this.scene, this.camera);
      if (lens) { R.clearDepth(); R.render(this.over, this.overCam); }
    } else if (view === 'grind') {
      this.grinder.set(this.grindP, now, dt, this.grinding);
      R.clear(); R.render(this.grinder.scene, this.camera);
    } else {
      this.macro.props.visible = true; this.macro.state({ wet: 0, level: 0, gas: 0 }, now);
      R.clear(); R.render(this.macro.scene, this.camera);
    }
  }

  // 前 80 格（或累積 4 秒）的中位數太慢就先降畫質；降了還是慢才交回 SVG
  watchSpeed(dt) {
    if (this.speedChecked) return;
    const F = this.frameTimes; F.push(dt); this.watchSum = (this.watchSum || 0) + dt;
    if (F.length < 80 && (F.length < 12 || this.watchSum < 4000)) return;
    const m = F.sort((a, b) => a - b)[F.length >> 1]; this.watchSum = 0; this.frameTimes = [];
    if (m <= SLOW_MS) { this.speedChecked = true; return; }
    if (!this.low2) { this.low2 = true; this.renderer.setPixelRatio(1); this.renderer.shadowMap.autoUpdate = false; this.renderer.shadowMap.needsUpdate = true; this.resize(); window.dispatchEvent(new CustomEvent('stage3d', { detail: { low: true } })); return; }
    this.speedChecked = true; this.failed = true; window.dispatchEvent(new CustomEvent('stage3d', { detail: { slow: true } }));
  }
}

const S3 = new Stage3D();
window.Stage3D = S3;
const mount = () => {
  const el = document.getElementById('stage-3d');
  if (!el) return;
  S3.init(el).then(ok => window.dispatchEvent(new CustomEvent('stage3d', { detail: { ready: ok } })));
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
