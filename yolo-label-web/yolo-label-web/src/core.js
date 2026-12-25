"use strict";
/* 画面以外の処理: 保存先・推論の順番待ち・黄色ハイライト・動画の解析・書き出し。
   サーバーは使わず、すべてこのブラウザの中で動く。 */
const CLASSES = [
  {name: "enemy", color: "rgb(90,235,130)"},       // 0: 敵の体
  {name: "head", color: "rgb(255,175,70)"},        // 1: 敵の頭
  {name: "ally", color: "rgb(100,175,255)"},       // 2: 味方の体
  {name: "highlight", color: "rgb(255,240,90)"}];  // 3: 黄色ハイライト
const ENEMY = 0, HEAD = 1, ALLY = 2, HL = 3;
const HEAD_RATIO = [0.34, 0.24, 0.02];             // 頭の幅/体の幅, 高さ/体の高さ, 上端の位置
const HL_RULE = {hue: [55, 65], sat: 75, val: 75, min: 12, pad: 0.25};
const VAL_RATIO = 0.2;
const IMG_RE = /\.(jpe?g|png|bmp)$/i;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const stemOf = n => n.replace(/\.[^.]+$/, "");
const byName = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/* モデルのクラス名 → このツールのクラス番号。味方を先に判定する */
function mapClass(name) {
  const n = name.trim().toLowerCase(), has = (...k) => k.some(x => n.includes(x));
  if (has("ally", "friend", "teammate", "味方")) return ALLY;
  if (has("head")) return HEAD;
  if (has("high", "yellow", "marker", "outline")) return HL;
  if (has("enemy", "body", "person", "character", "target", "player")) return ENEMY;
  return null;
}
function clampBox(x1, y1, x2, y2, w, h) {
  const xs = [clamp(x1, 0, w), clamp(x2, 0, w)].sort((a, b) => a - b);
  const ys = [clamp(y1, 0, h), clamp(y2, 0, h)].sort((a, b) => a - b);
  return [xs[0], ys[0], xs[1], ys[1]];
}
function boxIou(a, b) {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  return w * h / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - w * h);
}

/* ---- YOLO ラベル ---- */
function parseLabel(text, w, h) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const v = line.trim().split(/\s+/).map(Number);
    if (v.length < 5 || v.slice(0, 5).some(x => !Number.isFinite(x))) continue;
    const [c, cx, cy, bw, bh] = v;
    if (bw * w < 1 || bh * h < 1) continue;
    out.push([Math.trunc(c), ...clampBox((cx - bw / 2) * w, (cy - bh / 2) * h, (cx + bw / 2) * w, (cy + bh / 2) * h, w, h)]);
  }
  return out;
}
function labelText(boxes, w, h) {
  let s = "";
  for (const [c, ...b] of boxes) {
    const [x1, y1, x2, y2] = clampBox(...b, w, h);
    if (x2 - x1 < 1 || y2 - y1 < 1) continue;
    s += [c, ...[(x1 + x2) / 2 / w, (y1 + y2) / 2 / h, (x2 - x1) / w, (y2 - y1) / h].map(v => v.toFixed(6))].join(" ") + "\n";
  }
  return s;
}

/* ---- 保存先。IdbStore=ブラウザの中 / DirStore=PC のフォルダ。使い方は同じ ---- */
const DB = {
  db: null,
  async open() {
    this.db = await new Promise((ok, ng) => {
      const q = indexedDB.open("yolo-label-tool", 1);
      q.onupgradeneeded = () => { for (const s of ["images", "labels", "kv"]) q.result.createObjectStore(s); };
      q.onsuccess = () => ok(q.result); q.onerror = () => ng(q.error);
    });
  },
  run(store, mode, fn) {
    return new Promise((ok, ng) => {
      const t = this.db.transaction(store, mode), r = fn(t.objectStore(store));
      t.oncomplete = () => ok(r && r.result);
      t.onabort = t.onerror = () => ng(t.error && t.error.name === "QuotaExceededError"
        ? new Error("ブラウザの保存容量がいっぱいです。保存先を PC のフォルダに変えてください") : t.error);
    });
  },
  get(s, k) { return this.run(s, "readonly", o => o.get(k)); },
  put(s, k, v) { return this.run(s, "readwrite", o => o.put(v, k)); },
  del(s, k) { return this.run(s, "readwrite", o => o.delete(k)); },
  keys(s) { return this.run(s, "readonly", o => o.getAllKeys()); },
  clear(s) { return this.run(s, "readwrite", o => o.clear()); }
};
class IdbStore {
  constructor() { this.name = "ブラウザの中"; this.folder = false; }
  images() { return DB.keys("images"); }
  labels() { return DB.keys("labels"); }
  image(n) { return DB.get("images", n); }
  putImage(n, b) { return DB.put("images", n, b); }
  async label(stem) { const t = await DB.get("labels", stem); return t === undefined ? null : t; }
  putLabel(stem, t) { return DB.put("labels", stem, t); }
  async remove(n) { await DB.del("images", n); await DB.del("labels", stemOf(n)); }
}
class DirStore {
  static async open(dir) {
    const s = new DirStore();
    s.name = dir.name; s.folder = true;
    s.img = await dir.getDirectoryHandle("images", {create: true});
    s.lbl = await dir.getDirectoryHandle("labels", {create: true});
    await s.write(dir, "classes.txt", CLASSES.map(c => c.name + "\n").join(""));
    return s;
  }
  async write(d, n, data) {
    const w = await (await d.getFileHandle(n, {create: true})).createWritable();
    await w.write(data); await w.close();
  }
  async read(d, n) {
    try { return await (await d.getFileHandle(n)).getFile(); }
    catch (e) { if (e.name === "NotFoundError") return undefined; throw e; }
  }
  async ls(d, re) { const out = []; for await (const [n, h] of d.entries()) if (h.kind === "file" && re.test(n)) out.push(n); return out; }
  images() { return this.ls(this.img, IMG_RE); }
  async labels() { return (await this.ls(this.lbl, /\.txt$/i)).map(stemOf); }
  image(n) { return this.read(this.img, n); }
  putImage(n, b) { return this.write(this.img, n, b); }
  async label(stem) { const f = await this.read(this.lbl, stem + ".txt"); return f ? f.text() : null; }
  putLabel(stem, t) { return this.write(this.lbl, stem + ".txt", t); }
  async remove(n) {
    for (const [d, f] of [[this.img, n], [this.lbl, stemOf(n) + ".txt"]])
      try { await d.removeEntry(f); } catch (e) { if (e.name !== "NotFoundError") throw e; }
  }
}

/* ---- モデル ---- */
async function unpack(key) {
  const b = await (await fetch("data:application/octet-stream;base64," + PACK[key].join(""))).blob();
  delete PACK[key];
  return new Uint8Array(await new Response(b.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}
function loadScript(src) {
  return new Promise((ok, ng) => {
    const s = document.createElement("script"); s.src = src; s.onload = ok;
    s.onerror = () => ng(new Error(src + " を読み込めません。フォルダごと置いてあるか確認してください"));
    document.head.append(s);
  });
}
const Model = {
  worker: null, wait: new Map(), id: 0, name: "", gpu: false, map: [], names: [], conf: 0.25,
  call(op, arg, move = []) {
    return new Promise((ok, ng) => { this.wait.set(++this.id, [ok, ng]); this.worker.postMessage({id: this.id, op, arg}, move); });
  },
  async start() {
    await Promise.all(ASSETS.map(a => loadScript("assets/" + a)));
    const own = await DB.get("kv", "model").catch(() => null);
    const [src, wasm, built] = await Promise.all([unpack("ort"), unpack("ort-wasm"), unpack("model")]);
    this.builtin = built;
    const code = new TextDecoder().decode(src) + "\n;(" + workerMain + ")();";
    this.worker = new Worker(URL.createObjectURL(new Blob([code], {type: "text/javascript"})));
    this.worker.onmessage = e => {
      const {id, ok, err} = e.data, w = this.wait.get(id); this.wait.delete(id);
      if (err === undefined) w[0](ok); else w[1](new Error(err));
    };
    this.worker.onerror = e => { for (const w of this.wait.values()) w[1](new Error(e.message || "推論の部品を起動できません")); this.wait.clear(); };
    const cpu = new URLSearchParams(location.search).has("cpu");
    try { await this.use(own ? own.name : MODEL_NAME, own ? own.bytes : built, wasm, cpu); }
    catch (e) { if (!own) throw e; await this.use(MODEL_NAME, built, null, cpu); }
  },
  async use(name, bytes, wasm = null, cpu = false) {
    const r = await this.call("load", {wasm, bytes, cpu}, wasm ? [wasm.buffer] : []);
    Object.assign(this, {name, gpu: r.gpu, names: r.names, map: r.names.map(n => mapClass(n || ""))});
  },
  async infer(blob) {
    const r = await this.call("infer", {blob, conf: this.conf});
    this.gpu = r.gpu;
    return r.boxes.map(b => [this.map[b[0]], ...b.slice(1, 5)]).filter(b => b[0] !== null && b[0] !== undefined);
  }
};

/* ---- 画像・ラベル・一括推論 ---- */
const Core = {
  store: null, queue: [], current: null, skip: false, finished: 0, errors: 0, done: [], pumping: false,
  frames: new Map(), scanJob: {running: false}, cancel: false,

  async list() {
    const [im, lb] = await Promise.all([this.store.images(), this.store.labels()]), have = new Set(lb);
    return im.sort(byName).map(n => [n, have.has(stemOf(n))]);
  },
  /* 直近3枚だけ展開したまま持っておく */
  async frame(name) {
    if (this.frames.has(name)) return this.frames.get(name);
    const blob = await this.store.image(name);
    if (!blob) throw new Error("画像が見つかりません: " + name + "（F5 で読み直してください）");
    let bmp;
    try { bmp = await createImageBitmap(blob); } catch (e) { throw new Error("画像を読めません: " + name); }
    const f = {blob, bmp, w: bmp.width, h: bmp.height};
    this.frames.set(name, f);
    while (this.frames.size > 3) this.frames.delete(this.frames.keys().next().value);
    return f;
  },
  async item(name) {
    const f = await this.frame(name), t = await this.store.label(stemOf(name));
    return {bmp: f.bmp, w: f.w, h: f.h, saved: t !== null, boxes: t === null ? [] : parseLabel(t, f.w, f.h)};
  },
  /* force=false は「見ただけの推論結果」。既にラベルがあれば書かない */
  async save(name, boxes, force) {
    const f = await this.frame(name), stem = stemOf(name);
    if (!force && await this.store.label(stem) !== null) return {written: false};
    if (force) {                                   // 手で直したものは、待っている一括推論で上書きさせない
      this.queue = this.queue.filter(q => q[0] !== name);
      if (this.current === name) this.skip = true;
    }
    await this.store.putLabel(stem, labelText(boxes, f.w, f.h));
    return {written: true};
  },
  async infer(name) {
    if (!Model.name) throw new Error("モデルがまだ読み込まれていません");
    const f = await this.frame(name), out = [];
    for (const [c, ...b] of await Model.infer(f.blob)) {
      const x = clampBox(...b, f.w, f.h);
      if (x[2] - x[0] >= 1 && x[3] - x[1] >= 1) out.push([c, ...x]);
    }
    return out;
  },
  /* 同じ名前で中身が違うときは番号を付け、前の画像とラベルを守る */
  async addImage(name, blob) {
    name = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
    for (let i = 1; ; i++) {
      const n = i === 1 ? name : name.replace(/(\.[^.]+)$/, "_" + i + "$1"), old = await this.store.image(n);
      if (!old) { await this.store.putImage(n, blob); return {name: n, added: true}; }
      if (old.size === blob.size) {
        const [a, b] = (await Promise.all([old.arrayBuffer(), blob.arrayBuffer()])).map(x => new Uint8Array(x));
        if (a.every((v, k) => v === b[k])) return {name: n, added: false};
      }
    }
  },
  async remove(name) {
    this.queue = this.queue.filter(q => q[0] !== name);
    this.frames.delete(name);
    await this.store.remove(name);
  },
  setStore(s) { this.store = s; this.queue = []; if (this.current) this.skip = true; this.frames.clear(); },

  enqueue(names, overwrite) {
    if (!this.pumping) { this.finished = 0; this.errors = 0; }
    const s = new Set(names);
    this.queue = this.queue.filter(q => !s.has(q[0])).concat(names.map(n => [n, overwrite]));
    if (!this.pumping) this.pump();
    return names.length;
  },
  async pump() {
    this.pumping = true;
    while (this.queue.length) {
      const [name, overwrite] = this.queue.shift(), store = this.store;
      this.current = name; this.skip = false;
      try {
        const boxes = await this.infer(name), f = await this.frame(name), stem = stemOf(name);
        if (!this.skip && store === this.store && (overwrite || await store.label(stem) === null)) {
          await store.putLabel(stem, labelText(boxes, f.w, f.h));
          this.done.push(name);
        }
      } catch (e) { console.warn("推論エラー", name, e); this.errors++; }   // 失敗した画像のラベルには触らない
      this.finished++; this.current = null;
    }
    this.pumping = false;
  },
  job(since) {
    const left = this.queue.length + (this.current !== null ? 1 : 0);
    return {left, total: this.finished + left, errors: this.errors, done: this.done.slice(since), seq: this.done.length, scan: {...this.scanJob}};
  },

  /* ---- 黄色ハイライト（OpenCV の HSV 変換と同じ整数計算） ---- */
  async highlights(name, boxes) {
    const f = await this.frame(name), {w, h} = f;
    const c = new OffscreenCanvas(w, h).getContext("2d", {willReadFrequently: true}); c.drawImage(f.bmp, 0, 0);
    const mask = yellowMask(c.getImageData(0, 0, w, h).data, w, h);
    const enemies = boxes.filter(b => b[0] === ENEMY);
    const found = enemies.length ? enemies.map(b => yellowNear(mask, w, h, b.slice(1))).filter(Boolean) : yellowAll(mask, w, h);
    const have = boxes.filter(b => b[0] === HL).map(b => b.slice(1)), add = [];
    for (const b of found) if (!have.some(x => boxIou(x, b) > 0.6)) { have.push(b); add.push([HL, ...b]); }
    return {found: found.length, boxes: add};
  },

  /* ---- 学習用データの書き出し（ZIP） ---- */
  async exportZip(progress) {
    const files = (await this.list()).filter(f => f[1]).map(f => f[0]);
    if (!files.length) throw new Error("ラベルを保存した画像がありません");
    let s = 1;                                      // 毎回同じ分け方になるように固定の乱数を使う
    const rnd = () => { s = (s * 48271) % 2147483647; return s / 2147483647; };
    for (let i = files.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [files[i], files[j]] = [files[j], files[i]]; }
    let nv = Math.round(files.length * VAL_RATIO); if (files.length >= 4 && !nv) nv = 1;
    const zip = new Zip();
    await zip.add("dataset/data.yaml", "train: images/train\nval: images/val\nnames:\n" + CLASSES.map((c, i) => `  ${i}: ${c.name}\n`).join(""));
    for (const [i, n] of files.entries()) {
      const d = i < nv ? "val" : "train";
      await zip.add(`dataset/images/${d}/${n}`, await this.store.image(n));
      await zip.add(`dataset/labels/${d}/${stemOf(n)}.txt`, await this.store.label(stemOf(n)));
      progress(i + 1, files.length);
    }
    return {blob: zip.finish(), train: files.length - nv, val: nv};
  }
};

function yellowMask(px, w, h) {
  const m = new Uint8Array(w * h), lo = Math.floor(HL_RULE.hue[0] / 2), hi = Math.ceil(HL_RULE.hue[1] / 2);
  const sMin = Math.ceil(HL_RULE.sat * 2.55), vMin = Math.ceil(HL_RULE.val * 2.55);
  for (let i = 0, p = 0; i < m.length; i++, p += 4) {
    const r = px[p], g = px[p + 1], b = px[p + 2], v = Math.max(r, g, b), d = v - Math.min(r, g, b);
    if (v < vMin || !d) continue;
    if ((d * Math.round((255 << 12) / v) + 2048) >> 12 < sMin) continue;
    let k = v === r ? g - b : v === g ? b - r + 2 * d : r - g + 4 * d;
    k = (k * Math.round((180 << 12) / (6 * d)) + 2048) >> 12; if (k < 0) k += 180;
    if (k >= lo && k <= hi) m[i] = 1;
  }
  return m;
}
function yellowNear(m, w, h, [x1, y1, x2, y2]) {
  const bw = Math.max(1, x2 - x1) * HL_RULE.pad, bh = Math.max(1, y2 - y1) * HL_RULE.pad;
  const ax = Math.max(0, Math.floor(x1 - bw)), ay = Math.max(0, Math.floor(y1 - bh));
  const bx = Math.min(w, Math.ceil(x2 + bw)), by = Math.min(h, Math.ceil(y2 + bh));
  let n = 0, l = w, t = h, r = -1, b = -1;
  for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) if (m[y * w + x]) {
    n++; if (x < l) l = x; if (x > r) r = x; if (y < t) t = y; if (y > b) b = y;
  }
  return n < HL_RULE.min ? null : [l, t, r + 1, b + 1];
}
/* 近くの黄色（9×9 で太らせてつながるもの）をひとまとまりとして囲む */
function yellowAll(m, w, h) {
  const R = 4, fat = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[y * w + x])
    for (let j = Math.max(0, y - R); j <= Math.min(h - 1, y + R); j++) fat.fill(1, j * w + Math.max(0, x - R), j * w + Math.min(w, x + R + 1));
  const out = [], st = [];
  for (let s = 0; s < fat.length; s++) {
    if (!fat[s]) continue;
    let n = 0, l = w, t = h, r = -1, b = -1;
    fat[s] = 0; st.push(s);
    while (st.length) {
      const i = st.pop(), x = i % w, y = (i - x) / w;
      if (m[i]) { n++; if (x < l) l = x; if (x > r) r = x; if (y < t) t = y; if (y > b) b = y; }
      for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
        const u = x + k, v = y + j, q = v * w + u;
        if (u >= 0 && u < w && v >= 0 && v < h && fat[q]) { fat[q] = 0; st.push(q); }
      }
    }
    if (n >= HL_RULE.min) out.push([l, t, r + 1, b + 1]);
  }
  return out;
}

/* ---- 無圧縮 ZIP ---- */
class Zip {
  constructor() { this.parts = []; this.dir = []; this.pos = 0; }
  static crc(u8) {
    const T = Zip.T || (Zip.T = Uint32Array.from({length: 256}, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1; return n; }));
    let c = -1; for (let i = 0; i < u8.length; i++) c = T[(c ^ u8[i]) & 255] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  }
  async add(name, data) {
    const blob = new Blob([data]), n = new TextEncoder().encode(name), crc = Zip.crc(new Uint8Array(await blob.arrayBuffer()));
    if (this.pos + blob.size > 0xF0000000 || this.dir.length >= 65000) throw new Error("データが大きすぎて ZIP にできません（約4GBまで）。保存先をフォルダにして images と labels を直接使ってください");
    const h = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20], [6, 0x800], [8, 0], [10, 0], [12, 0x21], [14, crc, 4], [18, blob.size, 4], [22, blob.size, 4], [26, n.length], [28, 0]]
      .forEach(([o, v, s]) => s ? h.setUint32(o, v, true) : h.setUint16(o, v, true));
    this.dir.push([n, crc, blob.size, this.pos]);
    this.parts.push(h, n, blob); this.pos += 30 + n.length + blob.size;
  }
  finish() {
    let size = 0;
    for (const [n, crc, len, off] of this.dir) {
      const h = new DataView(new ArrayBuffer(46));
      [[0, 0x02014b50, 4], [4, 20], [6, 20], [8, 0x800], [14, 0x21], [16, crc, 4], [20, len, 4], [24, len, 4], [28, n.length], [42, off, 4]]
        .forEach(([o, v, s]) => s ? h.setUint32(o, v, true) : h.setUint16(o, v, true));
      this.parts.push(h, n); size += 46 + n.length;
    }
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, this.dir.length, true); e.setUint16(10, this.dir.length, true);
    e.setUint32(12, size, true); e.setUint32(16, this.pos, true);
    return new Blob([...this.parts, e], {type: "application/zip"});
  }
}
