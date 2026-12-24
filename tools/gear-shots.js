// 用沖煮檯的 3D 畫面輸出圖鑑圖 img/gear/<器具>.webp（透明背景，640×640）
// 用法：node tools/gear-shots.js   需要 playwright；THREE_DIR 可指定本機的 three@0.170.0 套件目錄（離線時用）
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
// 器具 → [沖煮法, 時間軸位置]：挑粉層與液體都看得到的一刻
const SHOTS = { cone: ['v60', 0.62], origami: ['origami', 0.62], flat: ['kalita', 0.62], chemex: ['chemex', 0.6], clever: ['clever', 0.86], press: ['frenchpress', 0.5], aero: ['aeropress', 0.6],
  siphon: ['siphon', 0.6], jar: ['coldbrew', 0.08], espresso: ['espresso', 0.8], moka: ['moka', 0.9], cezve: ['turkish', 0.55], phin: ['phin', 0.5], tower: ['colddrip', 0.5] };

(async () => {
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  if (process.env.THREE_DIR) await page.route(/cdn\.jsdelivr\.net\/npm\/three@/, r => r.fulfill({ path: path.join(process.env.THREE_DIR, r.request().url().split('three@0.170.0/')[1]), contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' } }));
  await page.goto('file://' + path.join(root, 'index.html'));
  await page.waitForFunction(() => window.Stage3D && (window.Stage3D.ready || window.Stage3D.failed), null, { timeout: 60000 });
  for (const [draw, [method, at]] of Object.entries(SHOTS)) {
    const url = await page.evaluate(async ({ method, at }) => {
      const S = window.Stage3D; S.loop = () => {}; S.speedChecked = true; S.setLens(false);
      document.querySelector(`[data-method="${method}"]`).click(); await new Promise(r => setTimeout(r, 60));
      const tr = document.querySelector('#tl-track'), b = tr.getBoundingClientRect(); tr.dispatchEvent(new MouseEvent('click', { clientX: b.left + b.width * at, bubbles: true }));
      for (let i = 0; i < 25; i++) S.animate(1000 + i * 40, 0.05);
      const kit = S.kit[S.cur], w = Math.min(S.cur === 'cezve' ? 0.235 : 0.19, Math.max(kit.box.max.x - kit.box.min.x, kit.box.max.z - kit.box.min.z));
      S.kettle.visible = S.stream.visible = S.stick.visible = false; S.steam.forEach(s => { s.visible = false; });
      S.counter.scale.set(w * 4.6, 1, w * 4.6);
      const box = kit.box.clone(); box.min.y = -0.018;
      S.renderer.setPixelRatio(1); S.renderer.setSize(1280, 1280, false); S.camera.aspect = 1; S.camera.updateProjectionMatrix();
      const v = S.fit(box, -0.38, 1.13, 0.84); S.camera.position.setFromSphericalCoords(v.dist, v.phi, v.theta).add(v.target); S.camera.lookAt(v.target);
      S.renderer.clear(); S.renderer.render(S.scene, S.camera);
      const c = document.createElement('canvas'); c.width = c.height = 640; const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(S.renderer.domElement, 0, 0, 640, 640);
      S.counter.scale.set(1.4, 1, 1.4); return c.toDataURL('image/webp', 0.86);
    }, { method, at });
    const out = path.join(root, 'img', 'gear', draw + '.webp'); fs.writeFileSync(out, Buffer.from(url.split(',')[1], 'base64')); console.log(path.relative(root, out), fs.statSync(out).size);
  }
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
