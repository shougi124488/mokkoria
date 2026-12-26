"use strict";
/* 推論用ワーカーの中身。file:// でも動くように、文字列にして Blob から起動する（core.js の startWorker）。
   前処理と後処理は ultralytics の predict と同じ手順。 */
function workerMain() {
  const ort = self.__ort;
  let model = null, meta = null, ep = "", why = "", sessions = new Map();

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
    walk(u8, (f, v) => {
      if (f !== 14) return;
      const kv = {}; walk(v, (g, s) => { kv[g] = dec.decode(s); });
      out[kv[1]] = kv[2];
    });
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
    return {names, h: +size[0], w: +(size[1] || size[0]), stride: +(m.stride || 32), dynamic: /'dynamic':\s*True/.test(m.args || "")};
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
    const r = await s.run({[s.inputNames[0]]: new ort.Tensor("float32", lb.data, [1, 3, lb.H, lb.W])});
    const t = r[s.outputNames[0]], d = await t.getData(), dims = t.dims.slice();
    t.dispose();
    if (!Number.isFinite(d[0])) throw new Error("計算結果が正しくありません");
    return [d, dims];
  }

  const jobs = {
    async load({wasm, bytes, cpu}) {
      if (wasm) { ort.env.wasm.wasmBinary = wasm; ort.env.wasm.numThreads = 1; ort.env.logLevel = "error"; }
      const next = parse(bytes);
      for (const s of sessions.values()) await s.release().catch(() => {});
      sessions = new Map(); model = bytes; meta = next;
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
      return {names: meta.names, imgsz: Math.max(meta.w, meta.h), gpu: ep === "webgpu", why};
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
    chain = chain.then(() => jobs[op](arg)).then(
      ok => postMessage({id, ok}), x => postMessage({id, err: String(x && x.message || x)}));
  };
}
