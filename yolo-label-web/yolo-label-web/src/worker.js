"use strict";
/* 推論用ワーカーの中身。file:// でも動くように、文字列にして Blob から起動する（core.js の startWorker）。
   前処理と後処理は ultralytics の predict と同じ手順。 */
function workerMain() {
  const ort = self.__ort;
  let model = null, meta = null, head = null, ep = "", why = "", sessions = new Map();

  /* ONNX ファイル（protobuf）の末尾にある metadata_props だけを読む */
  function readMeta(u8) {
    const dec = new TextDecoder(), out = {};
    const varint = (b, p) => { let r = 0, m = 1, x; do { x = b[p.i++]; r += (x & 127) * m; m *= 128; } while (x & 128); return r; };
    const walk = (b, fn) => {
      const p = {i: 0};
      while (p.i < b.length) {
        const k = varint(b, p), f = Math.floor(k / 8), w = k % 8;
        if (w === 0) varint(b, p);
        else if (w === 1) p.i += 8;
        else if (w === 5) p.i += 4;
        else if (w === 2) { const n = varint(b, p); if (p.i + n > b.length) throw 0; fn(f, b.subarray(p.i, p.i + n)); p.i += n; }
        else throw 0;
      }
    };
    // あとから書き換える「最後の層」の重みの場所も控えておく（raw_data の部分配列なので、書くとモデル本体が変わる）
    const last = {};
    walk(u8, (f, v) => {
      if (f === 14) { const kv = {}; walk(v, (g, s) => { kv[g] = dec.decode(s); }); out[kv[1]] = kv[2]; }
      if (f === 7) walk(v, (g, t) => {
        if (g !== 5) return;
        let name = "", raw = null; walk(t, (h, x) => { if (h === 8) name = dec.decode(x); if (h === 9) raw = x; });
        const m = /^model\.\d+\.cv([23])\.(\d)\.2\.(weight|bias)$/.exec(name); if (m && raw) last[(m[1] === "2" ? "b" : "c") + m[2] + m[3][0]] = raw;
      });
    });
    out.last = last;
    return out;
  }
  function parse(u8) {
    let m;
    try { m = readMeta(u8); } catch (e) { throw new Error("ONNX ファイルとして読めません"); }
    if (!m.names) throw new Error("クラス名が入っていません。ultralytics の yolo export で作った .onnx を使ってください");
    if (m.task && m.task !== "detect") throw new Error("物体検出（detect）以外のモデルは使えません");
    const names = [];
    for (const x of m.names.matchAll(/(\d+)\s*:\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)) names[+x[1]] = x[2] ?? x[3];
    const size = (m.imgsz || "").match(/\d+/g) || [640, 640];
    return {last: Object.keys(m.last).length === 12 ? m.last : null, untrained: (m.untrained || "").split(",").filter(Boolean), names, h: +size[0], w: +(size[1] || size[0]), stride: +(m.stride || 32), dynamic: /'dynamic':\s*True/.test(m.args || "")};
  }

  async function session(H, W) {
    const key = H + "x" + W;
    if (sessions.has(key)) return sessions.get(key);
    // 画像の縦横比が変わったら作り直す。古いものは2つまで残す
    while (sessions.size >= 2) { const k = sessions.keys().next().value; const s = sessions.get(k); sessions.delete(k); await s.release(); }
    const s = await ort.InferenceSession.create(model, {
      executionProviders: [ep], graphOptimizationLevel: "all",
      ...(meta.dynamic ? {freeDimensionOverrides: {batch: 1, height: H, width: W}} : {})});
    sessions.set(key, s);
    return s;
  }
  async function useCpu() {
    for (const s of sessions.values()) await s.release().catch(() => {});
    sessions = new Map(); ep = "wasm";
  }

  const round = x => { const r = Math.round(x); return Math.abs(x % 1) === 0.5 && r % 2 ? r - 1 : r; };   // Python の round
  /* 縦横比を保って縮小し、余白を灰色(114)で埋める。補間は cv2.INTER_LINEAR と同じ位置で取る */
  function letterbox(px, w, h) {
    const r = Math.min(meta.h / h, meta.w / w), nw = round(w * r), nh = round(h * r);
    let dw = meta.w - nw, dh = meta.h - nh;
    if (meta.dynamic) { dw %= meta.stride; dh %= meta.stride; }
    const W = nw + dw, H = nh + dh, left = round(dw / 2 - 0.1), top = round(dh / 2 - 0.1);
    const out = new Float32Array(3 * W * H).fill(114 / 255), A = W * H;
    const axis = (n, src) => {
      const a = new Int32Array(n), b = new Int32Array(n), f = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const s = (i + 0.5) * src / n - 0.5, k = Math.floor(s);
        a[i] = Math.max(0, Math.min(src - 1, k)); b[i] = Math.max(0, Math.min(src - 1, k + 1)); f[i] = s - k;
      }
      return [a, b, f];
    };
    const [x0, x1, fx] = axis(nw, w), [y0, y1, fy] = axis(nh, h);
    for (let y = 0; y < nh; y++) {
      const p = y0[y] * w, q = y1[y] * w, v = fy[y], o = (y + top) * W + left;
      for (let x = 0; x < nw; x++) {
        const a = (p + x0[x]) * 4, b = (p + x1[x]) * 4, c = (q + x0[x]) * 4, d = (q + x1[x]) * 4, u = fx[x];
        const wa = (1 - u) * (1 - v), wb = u * (1 - v), wc = (1 - u) * v, wd = u * v;
        for (let k = 0; k < 3; k++)
          out[k * A + o + x] = Math.round(px[a + k] * wa + px[b + k] * wb + px[c + k] * wc + px[d + k] * wd) / 255;
      }
    }
    return {data: out, W, H, r, left, top};
  }
  function iou(a, b) {
    const w = Math.min(a[3], b[3]) - Math.max(a[1], b[1]), h = Math.min(a[4], b[4]) - Math.max(a[2], b[2]);
    if (w <= 0 || h <= 0) return 0;
    const i = w * h;
    return i / ((a[3] - a[1]) * (a[4] - a[2]) + (b[3] - b[1]) * (b[4] - b[2]) - i);
  }
  function decode(d, dims, conf) {
    const c = [];
    if (dims[2] === 6 && dims[1] <= 1000) {                 // NMS 込みで書き出したモデル
      for (let i = 0; i < dims[1]; i++) if (d[i * 6 + 4] > conf) c.push([Math.round(d[i * 6 + 5]), d[i * 6], d[i * 6 + 1], d[i * 6 + 2], d[i * 6 + 3], d[i * 6 + 4]]);
      return c;
    }
    const n = dims[2], nc = dims[1] - 4;
    for (let i = 0; i < n; i++) {
      let k = -1, s = conf;
      for (let j = 0; j < nc; j++) { const v = d[(4 + j) * n + i]; if (v > s) { s = v; k = j; } }
      if (k < 0) continue;
      const x = d[i], y = d[n + i], w = d[2 * n + i] / 2, h = d[3 * n + i] / 2;
      c.push([k, x - w, y - h, x + w, y + h, s]);
    }
    c.sort((a, b) => b[5] - a[5]);
    const keep = [];
    for (const b of c) {
      if (keep.length >= 300) break;
      if (!keep.some(k => k[0] === b[0] && iou(k, b) > 0.7)) keep.push(b);
    }
    return keep;
  }
  async function run(lb) {
    const s = await session(lb.H, lb.W);
    const r = await s.run({[s.inputNames[0]]: new ort.Tensor("float32", lb.data, [1, 3, lb.H, lb.W])}, [s.outputNames[0]]);
    const t = r[s.outputNames[0]], d = await t.getData(), dims = t.dims.slice();
    t.dispose();
    if (!Number.isFinite(d[0])) throw new Error("計算結果が正しくありません");
    return [d, dims];
  }

  /* ==== 確認済みの画像でモデルを更新する ====
     特徴を取り出す部分は変えず、枠の位置とクラスを決める「最後の層」だけを学習しなおす。
     層は1段なので、ブラウザの中でも数分で終わり、少ない枚数でも壊れにくい。 */
  const REG = 16, STRIDE = [8, 16, 32];
  let base = null, ft = null;
  const floats = raw => new Float32Array(raw.slice().buffer);
  const readHead = l => [0, 1, 2].map(i => ({b: {w: floats(l["b" + i + "w"]), b: floats(l["b" + i + "b"])}, c: {w: floats(l["c" + i + "w"]), b: floats(l["c" + i + "b"])}}));
  const cloneHead = h => h.map(v => ({b: {w: v.b.w.slice(), b: v.b.b.slice()}, c: {w: v.c.w.slice(), b: v.c.b.slice()}}));
  const writeHead = (l, h) => h.forEach((v, i) => { for (const k of "bc") { l[k + i + "w"].set(new Uint8Array(v[k].w.buffer)); l[k + i + "b"].set(new Uint8Array(v[k].b.buffer)); } });
  const sig = x => 1 / (1 + Math.exp(-x));
  async function decodeImage(blob) {
    const bmp = await createImageBitmap(blob), w = bmp.width, h = bmp.height, c = new OffscreenCanvas(w, h).getContext("2d", {willReadFrequently: true});
    c.drawImage(bmp, 0, 0); bmp.close(); return letterbox(c.getImageData(0, 0, w, h).data, w, h);
  }
  /* 最後の層に入る直前の特徴。マス目ごとに [位置用, クラス用] */
  async function feats(lb) {
    const s = await session(lb.H, lb.W), r = await s.run({[s.inputNames[0]]: new ort.Tensor("float32", lb.data, [1, 3, lb.H, lb.W])}, ["fb0", "fc0", "fb1", "fc1", "fb2", "fc2"]);
    const out = [];
    for (let i = 0; i < 3; i++) {
      const o = {w: lb.W / STRIDE[i], h: lb.H / STRIDE[i], s: STRIDE[i]};
      for (const k of "bc") { const t = r["f" + k + i], d = await t.getData(), C = t.dims[1], n = o.w * o.h, x = new Float32Array(n * C); for (let c = 0; c < C; c++) for (let j = 0; j < n; j++) x[j * C + c] = d[c * n + j]; o[k] = x; o["n" + k] = C; t.dispose(); }
      out.push(o);
    }
    return out;
  }
  function mul(x, at, C, L, out) { const n = L.b.length; for (let k = 0; k < n; k++) { let s = L.b[k]; const o = k * C; for (let j = 0; j < C; j++) s += L.w[o + j] * x[at + j]; out[k] = s; } }
  const tmp = new Float32Array(4 * REG);
  function boxAt(x, at, C, L, px, py, s) {
    mul(x, at, C, L, tmp); const d = [0, 0, 0, 0];
    for (let k = 0; k < 4; k++) { let m = -1e9, z = 0, e = 0; for (let j = 0; j < REG; j++) m = Math.max(m, tmp[k * REG + j]); for (let j = 0; j < REG; j++) { const p = Math.exp(tmp[k * REG + j] - m); z += p; e += p * j; } d[k] = e / z * s; }
    return [px - d[0], py - d[1], px + d[2], py + d[3]];
  }
  const iouBox = (a, b) => { const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]); if (w <= 0 || h <= 0) return 0; return w * h / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - w * h); };
  const prior = (px, py, s, g) => { const hw = (g[2] - g[0]) / 2, hh = (g[3] - g[1]) / 2, c = Math.max(Math.abs(px - (g[0] + g[2]) / 2) / (hw + 4), Math.abs(py - (g[1] + g[3]) / 2) / (hh + 4)); return (1 - Math.min(1, c) * 0.5) * Math.exp(-Math.abs(Math.log2(Math.sqrt(4 * hw * hh) / (s * 5))) * 0.7); };
  let seed = 1; const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  /* 1枚分の学習材料: 枠の中のマス、間違えやすい背景のマス、ふつうの背景のマス */
  function collectCells(F, G, H) {
    const cand = F.map(() => new Set());
    for (const g of G) {
      const a = []; F.forEach((o, i) => { for (let j = 0; j < o.w * o.h; j++) { const px = (j % o.w + 0.5) * o.s, py = (Math.floor(j / o.w) + 0.5) * o.s; if (px > g[1] && px < g[3] && py > g[2] && py < g[4]) a.push([prior(px, py, o.s, g.slice(1)), i, j]); } });
      if (a.length < 3) { const o = F[0], cx = (g[1] + g[3]) / 2, cy = (g[2] + g[4]) / 2, n = []; for (let j = 0; j < o.w * o.h; j++) n.push([-Math.max(Math.abs((j % o.w + 0.5) * o.s - cx), Math.abs((Math.floor(j / o.w) + 0.5) * o.s - cy)), 0, j]); n.sort((p, q) => q[0] - p[0]); a.push(...n.slice(0, 4)); }
      a.sort((p, q) => q[0] - p[0]); for (const [, i, j] of a.slice(0, 60)) cand[i].add(j);
    }
    const neg = [], z = new Float32Array(H[0].c.b.length);
    F.forEach((o, i) => { for (let j = 0; j < o.w * o.h; j++) if (!cand[i].has(j)) { mul(o.c, j * o.nc, o.nc, H[i].c, z); let m = -1e9; for (const v of z) if (v > m) m = v; neg.push([m, i, j]); } });
    neg.sort((p, q) => q[0] - p[0]);
    const cells = [], push = (i, j, w, c) => { const o = F[i]; cells.push({i, w, c, px: (j % o.w + 0.5) * o.s, py: (Math.floor(j / o.w) + 0.5) * o.s, s: o.s, id: i * 1e6 + j, xb: o.b.slice(j * o.nb, (j + 1) * o.nb), xc: o.c.slice(j * o.nc, (j + 1) * o.nc)}); };
    cand.forEach((s, i) => { for (const j of s) push(i, j, 1, true); });
    for (const [, i, j] of neg.slice(0, 100)) push(i, j, 1, false);
    const rest = neg.slice(100), k = Math.min(150, rest.length); for (let q = 0; q < k; q++) { const [, i, j] = rest[Math.floor(rnd() * rest.length)]; push(i, j, rest.length / k, false); }
    return cells;
  }
  /* どのマスにどの枠を覚えさせるか（いまの予測と合いやすいマスを、1枠につき最大10個） */
  function assign(im, H) {
    const z = new Float32Array(H[0].c.b.length); for (const c of im.cells) { c.t = 0; c.g = null; if (c.c) { mul(c.xc, 0, c.xc.length, H[c.i].c, z); c.z = Array.from(z); c.box = boxAt(c.xb, 0, c.xb.length, H[c.i].b, c.px, c.py, c.s); } }
    for (const g of im.G) {
      const b = g.slice(1), tiny = Math.min(b[2] - b[0], b[3] - b[1]) < 16, a = [];
      for (const c of im.cells) if (c.c && (tiny ? Math.abs(c.px - (b[0] + b[2]) / 2) < 12 && Math.abs(c.py - (b[1] + b[3]) / 2) < 12 : c.px > b[0] && c.px < b[2] && c.py > b[1] && c.py < b[3])) { const q = iouBox(c.box, b); a.push([(Math.sqrt(sig(c.z[g[0]])) + 0.05) * (q ** 3 + 0.02) * prior(c.px, c.py, c.s, b), c, q]); }
      a.sort((p, q) => q[0] - p[0]); const top = a.slice(0, 10), m = Math.max(0.7, ...top.map(x => x[2]));
      for (const [v, c] of top) { const t = v / top[0][0] * m; if (t > c.t) { c.t = t; c.k = g[0]; c.g = b; } }
    }
  }
  /* Adam。元の重みから離れすぎないように引き戻しながら、1段の層を学習する */
  async function fitLayer(L, L0, X, n, C, batch, steps, lam, gradFn) {
    const K = L.b.length, s = new Float32Array(C), P = K * C + K, d = new Float32Array(P), g = new Float32Array(P), m1 = new Float32Array(P), m2 = new Float32Array(P), z = new Float32Array(K), dz = new Float32Array(K), W = new Float32Array(K * C);
    for (let i = 0; i < n; i++) for (let j = 0; j < C; j++) s[j] += X[i][j] ** 2; for (let j = 0; j < C; j++) s[j] = Math.max(0.05, Math.sqrt(s[j] / n));
    for (let k = 0; k < K; k++) { for (let j = 0; j < C; j++) d[k * C + j] = (L.w[k * C + j] - L0.w[k * C + j]) * s[j]; d[K * C + k] = L.b[k] - L0.b[k]; }
    const B = Math.min(batch, n);
    for (let it = 1; it <= steps; it++) {
      g.fill(0); for (let k = 0; k < K; k++) for (let j = 0; j < C; j++) W[k * C + j] = d[k * C + j] / s[j] + L0.w[k * C + j];
      for (let q = 0; q < B; q++) {
        const i = B === n ? q : Math.floor(rnd() * n), x = X[i];
        for (let k = 0; k < K; k++) { let v = L0.b[k] + d[K * C + k]; const o = k * C; for (let j = 0; j < C; j++) v += W[o + j] * x[j]; z[k] = v; }
        gradFn(i, z, dz, n / B);
        for (let k = 0; k < K; k++) { const e = dz[k]; if (Math.abs(e) < 1e-9) continue; const o = k * C; for (let j = 0; j < C; j++) g[o + j] += e * x[j] / s[j]; g[K * C + k] += e; }
      }
      const lr = 0.015 * (1 - it / steps) + 0.0008, c1 = 1 - 0.9 ** it, c2 = 1 - 0.999 ** it;
      for (let p = 0; p < P; p++) { const e = g[p] + (p < K * C ? 2 * lam * d[p] : 0); m1[p] = 0.9 * m1[p] + 0.1 * e; m2[p] = 0.999 * m2[p] + 0.001 * e * e; d[p] -= lr * (m1[p] / c1) / (Math.sqrt(m2[p] / c2) + 1e-8); }
      if (it % 10 === 0) { ft.step += 10; await new Promise(r => setTimeout(r)); if (ft.stop) throw new Error("中止しました"); }
    }
    for (let k = 0; k < K; k++) { for (let j = 0; j < C; j++) L.w[k * C + j] = d[k * C + j] / s[j] + L0.w[k * C + j]; L.b[k] = L0.b[k] + d[K * C + k]; }
  }
  const STEPS = 260;
  async function fit() {
    for (let round = 0; round < 2; round++) {
      let tot = 0; for (const im of ft.im) { assign(im, ft.H); for (const c of im.cells) tot += c.t; } if (!tot) throw new Error("学習できる枠がありません");
      for (let i = 0; i < 3; i++) {
        const cs = []; for (const im of ft.im) for (const c of im.cells) if (c.i === i) cs.push(c);
        const pos = cs.filter(c => c.g);
        if (cs.length) await fitLayer(ft.H[i].c, base[i].c, cs.map(c => c.xc), cs.length, cs[0].xc.length, 3000, STEPS, 3e-4, (q, z, dz, up) => { const c = cs[q], w = c.w * up / tot; for (let k = 0; k < z.length; k++) dz[k] = (sig(z[k]) - (c.g && c.k === k ? c.t : 0)) * w; });
        if (pos.length) {
          const sum = pos.reduce((a, c) => a + c.t, 0);
          await fitLayer(ft.H[i].b, base[i].b, pos.map(c => c.xb), pos.length, pos[0].xb.length, 600, STEPS, 1e-3, (q, z, dz, up) => {
            const c = pos[q], w = c.t * up / sum / 4, e = [c.px - c.g[0], c.py - c.g[1], c.g[2] - c.px, c.g[3] - c.py];
            for (let k = 0; k < 4; k++) { const v = Math.max(0, Math.min(14.99, e[k] / c.s)), l = Math.floor(v), f = v - l; let m = -1e9, t = 0; for (let j = 0; j < REG; j++) m = Math.max(m, z[k * REG + j]); for (let j = 0; j < REG; j++) t += Math.exp(z[k * REG + j] - m); for (let j = 0; j < REG; j++) dz[k * REG + j] = (Math.exp(z[k * REG + j] - m) / t - (j === l ? 1 - f : j === l + 1 ? f : 0)) * w; }
          });
        }
      }
    }
  }
  function detect(F, H, conf) {
    const c = [], z = new Float32Array(H[0].c.b.length);
    F.forEach((o, i) => { for (let j = 0; j < o.w * o.h; j++) { mul(o.c, j * o.nc, o.nc, H[i].c, z); let k = 0; for (let q = 1; q < z.length; q++) if (z[q] > z[k]) k = q; const v = sig(z[k]); if (v > conf) c.push([k, ...boxAt(o.b, j * o.nb, o.nb, H[i].b, (j % o.w + 0.5) * o.s, (Math.floor(j / o.w) + 0.5) * o.s, o.s), v]); } });
    c.sort((a, b) => b[5] - a[5]); const keep = []; for (const b of c) if (keep.length < 300 && !keep.some(k => k[0] === b[0] && iou(k, b) > 0.7)) keep.push(b);
    return keep;
  }

  const jobs = {
    ftStart() { if (!head) throw new Error("このモデルは更新に対応していません"); ft = {im: [], H: cloneHead(base), step: 0, stop: false}; seed = 1; },
    /* boxes: [クラス, x1, y1, x2, y2]（元の画像の座標） */
    async ftAdd({key, blob, boxes}) {
      const lb = await decodeImage(blob), F = await feats(lb), G = boxes.map(b => [b[0], b[1] * lb.r + lb.left, b[2] * lb.r + lb.top, b[3] * lb.r + lb.left, b[4] * lb.r + lb.top]);
      const cells = collectCells(F, G, ft.H), old = ft.im.find(m => m.key === key);
      if (!old) ft.im.push({key, G, cells}); else { const have = new Set(old.cells.map(c => c.id)); for (const c of cells) if (!c.c && c.w === 1 && !have.has(c.id)) old.cells.push(c); }   // 2周目は、新しく間違えるようになった背景だけ足す
    },
    async ftFit() { await fit(); },
    /* 学習に使っていない画像で、更新前と更新後を比べる。[クラスごとの 枠の数, 見つけた数, 出した数] */
    async ftEval({blob, boxes, conf}) {
      const lb = await decodeImage(blob), F = await feats(lb), G = boxes.map(b => [b[0], b[1] * lb.r + lb.left, b[2] * lb.r + lb.top, b[3] * lb.r + lb.left, b[4] * lb.r + lb.top]);
      return [base === head ? base : head, ft.H].map(H => {
        const P = detect(F, H, conf), out = meta.names.map(() => [0, 0, 0]), used = new Set(); for (const g of G) out[g[0]][0]++;
        for (const p of P) { out[p[0]][2]++; let j = -1, m = 0.5; G.forEach((g, i) => { if (g[0] === p[0] && !used.has(i)) { const v = iouBox(p.slice(1), g.slice(1)); if (v >= m) { m = v; j = i; } } }); if (j >= 0) { used.add(j); out[p[0]][1]++; } }
        return out;
      });
    },
    async ftApply() { head = ft.H; writeHead(meta.last, head); for (const s of sessions.values()) await s.release().catch(() => {}); sessions = new Map(); ft = null; return cloneHead(head); },
    ftEnd() { ft = null; },
    bytes() { return model.slice(); },

    async load({wasm, bytes, cpu, patch}) {
      if (wasm) { ort.env.wasm.wasmBinary = wasm; ort.env.wasm.numThreads = 1; ort.env.logLevel = "error"; }
      parse(bytes);
      for (const s of sessions.values()) await s.release().catch(() => {});
      sessions = new Map(); model = bytes.slice(); meta = parse(model); head = meta.last && readHead(meta.last);
      base = head && cloneHead(head); ft = null; if (patch && head) { head = patch; writeHead(meta.last, head); }
      if (!ep) {
        ep = "wasm";
        try {
          const a = !cpu && navigator.gpu && await navigator.gpu.requestAdapter({powerPreference: "high-performance"});
          if (a && !a.isFallbackAdapter && !(a.info && a.info.isFallbackAdapter)) ep = "webgpu";
          else if (!cpu) why = !navigator.gpu ? "このブラウザは WebGPU に対応していません" : "ブラウザが GPU を使わせていません。ブラウザの設定で「グラフィック アクセラレーション」をオンにして開き直してください";
        } catch (e) { /* GPU が使えないときは CPU */ }
      }
      // 16:9 の画像で一度動かし、GPU で失敗するなら CPU に切り替える
      const lb = letterbox(new Uint8ClampedArray(16 * 9 * 4), 16, 9);
      try { await run(lb); } catch (e) { if (ep === "wasm") throw e; why = "GPU での計算に失敗しました（" + String(e && e.message || e).slice(0, 160) + "）"; await useCpu(); await run(lb); }
      return {canTrain: !!head, untrained: meta.untrained, names: meta.names, imgsz: Math.max(meta.w, meta.h), gpu: ep === "webgpu", why};
    },
    async infer({blob, conf}) {
      const bmp = await createImageBitmap(blob), w = bmp.width, h = bmp.height;
      const c = new OffscreenCanvas(w, h).getContext("2d", {willReadFrequently: true});
      c.drawImage(bmp, 0, 0); bmp.close();
      const lb = letterbox(c.getImageData(0, 0, w, h).data, w, h);
      let r;
      try { r = await run(lb); } catch (e) { if (ep === "wasm") throw e; await useCpu(); r = await run(lb); }
      return {gpu: ep === "webgpu", boxes: decode(r[0], r[1], conf).map(b => [b[0], (b[1] - lb.left) / lb.r, (b[2] - lb.top) / lb.r, (b[3] - lb.left) / lb.r, (b[4] - lb.top) / lb.r, b[5]])};
    }};
  let chain = Promise.resolve();
  onmessage = e => {
    const {id, op, arg} = e.data;
    if (op === "ftStop") { if (ft) ft.stop = true; return; }
    if (op === "ftStep") { postMessage({id, ok: ft ? ft.step : 0}); return; }
    chain = chain.then(() => jobs[op](arg)).then(
      ok => postMessage({id, ok}), x => postMessage({id, err: String(x && x.message || x)}));
  };
}
