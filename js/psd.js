/* 粒徑分佈模型：把「研磨設定」變成一群有大有小的顆粒。
 * 體積分佈＝主峰（對數常態，寬度由磨豆機均勻度決定）＋細粉峰（約 55 µm，比例由引擎的 fines 決定）。
 * 引擎的細粉比例、粒徑圖、3D 粉粒都吃同一份模型，所以看到的粉和算出來的萃取是一致的。
 */
(function (root) {
  'use strict';
  const LO = Math.log(12), HI = Math.log(4000), N = 220, STEP = (HI - LO) / N;
  const DENSITY = 1.15;                         // 顆粒密度 g/cm³（含孔隙，估計值）
  const gauss = (x, mu, sg) => Math.exp(-0.5 * Math.pow((x - mu) / sg, 2)) / (sg * Math.sqrt(2 * Math.PI));

  // g: { parts:[{g,d}], fines, spread }（CoffeeEngine.grindProfile 的輸出）
  function model(g) {
    const tot = g.parts.reduce((s, p) => s + p.g, 0) || 1;
    const sg = 0.2 + 1.15 * g.spread;
    const build = scale => {
      const modes = g.parts.map(p => ({ w: (1 - g.fines) * p.g / tot, mu: Math.log(p.d * scale), sg }));
      g.parts.forEach(p => modes.push({ w: g.fines * p.g / tot, mu: Math.log(Math.min(55, p.d * 0.38)), sg: 0.5, fines: true }));
      return modes;
    };
    // 面板上的研磨值是整體中位數，細粉會把中位數往下拉，所以主峰要往上補一點
    const target = Math.exp(g.parts.reduce((s, p) => s + p.g / tot * Math.log(p.d), 0));
    let a = 0.9, b = 2.2, m = build(1);
    if (g.parts.length === 1) for (let i = 0; i < 22; i++) { const k = (a + b) / 2; m = build(k); if (quantile(m, 0.5) < target) a = k; else b = k; }
    return m;
  }
  const density = (m, d) => { const x = Math.log(d); return m.reduce((s, q) => s + q.w * gauss(x, q.mu, q.sg), 0); };  // 每單位 ln(d) 的體積比例
  function quantile(m, q) {
    let acc = 0;
    for (let i = 0; i < N; i++) {
      const x = LO + (i + 0.5) * STEP, dv = m.reduce((s, k) => s + k.w * gauss(x, k.mu, k.sg), 0) * STEP;
      if (acc + dv >= q) return Math.exp(LO + (i + (q - acc) / dv) * STEP);
      acc += dv;
    }
    return Math.exp(HI);
  }
  function stats(m) {
    let below = 0, inv = 0;
    for (let i = 0; i < N; i++) {
      const x = LO + (i + 0.5) * STEP, d = Math.exp(x), dv = density(m, d) * STEP;
      if (d < 100) below += dv;
      inv += dv / d;
    }
    const d10 = quantile(m, 0.1), d50 = quantile(m, 0.5), d90 = quantile(m, 0.9);
    return { d10, d50, d90, span: (d90 - d10) / d50, below100: below, area: 6 / DENSITY * inv * 1e4 };   // area：cm²/g（以球形估算）
  }
  // 依體積比例抽一顆的直徑（µm）
  function sample(m, rnd) {
    let u = rnd(), k = 0;
    while (k < m.length - 1 && u > m[k].w) { u -= m[k].w; k++; }
    const z = Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
    return Math.exp(m[k].mu + m[k].sg * Math.max(-2.6, Math.min(2.6, z)));
  }
  // 可重現的亂數（同樣參數每次長一樣）
  function rng(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  const api = { model, density, quantile, stats, sample, rng };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PSD = api;
})(typeof window !== 'undefined' ? window : globalThis);
