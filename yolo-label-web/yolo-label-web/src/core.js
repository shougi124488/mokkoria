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
    const [src, wasm, built] = await Promise.all([unpack("ort"), unpack("ort-wasm"), unpack(MODEL_KEY)]);
    this.builtin = built;
    const code = new TextDecoder().decode(src) + "\n;(" + workerMain + ")();";
    this.worker = new Worker(URL.createObjectURL(new Blob([code], {type: "text/javascript"})));
    this.worker.onmessage = e => {
      const {id, ok, err} = e.data, w = this.wait.get(id); this.wait.delete(id);
      if (err === undefined) w[0](ok); else w[1](new Error(err));
    };
    this.worker.onerror = e => { for (const w of this.wait.values()) w[1](new Error(e.message || "推論の部品を起動できません")); this.wait.clear(); };
    const cpu = new URLSearchParams(location.search).has("cpu");
    const name = own ? own.name : MODEL_NAME, up = await DB.get("kv", "patch").catch(() => null), fit = up && up.base === name ? up : null;
    try { await this.use(name, own ? own.bytes : built, wasm, cpu, fit); }
    catch (e) { if (!own && !fit) throw e; await this.use(MODEL_NAME, built, null, cpu); }
  },
  /* up: 確認済みの画像で更新した最後の層 {base, head, info} */
  async use(name, bytes, wasm = null, cpu = false, up = null) {
    const r = await this.call("load", {wasm, bytes, cpu, patch: up && up.head}, wasm ? [wasm.buffer] : []);
    Object.assign(this, {name, canTrain: r.canTrain, untrained: up ? r.untrained.filter(n => !up.info.classes.includes(n)) : r.untrained, info: up && up.info, gpu: r.gpu, why: r.why, names: r.names, map: r.names.map(n => mapClass(n || ""))});
  },
  /* items: [{key, blob, boxes, hold}]。hold=true の画像は学習に使わず、更新前後の比較だけに使う */
  async update(items, tick) {
    const back = CLASSES.map((c, i) => this.map.indexOf(i)), conv = b => b.filter(x => back[x[0]] >= 0).map(x => [back[x[0]], ...x.slice(1)]);
    const tr = items.filter(x => !x.hold), te = items.filter(x => x.hold), all = tr.length * 2 + te.length, FIT = 4 * 3 * 260; let n = 0;
    const load = async x => ({key: x.key, blob: await x.blob(), boxes: conv(x.boxes)});
    const part = (a, note) => tick(a, note);
    await this.call("ftStart");
    try {
      for (let pass = 0; pass < 2; pass++) {
        for (const x of tr) { await this.call("ftAdd", await load(x)); part(++n / all * 0.5 + pass * 0.25, "画像を見ています"); if (this.stop) throw new Error("中止しました"); }
        const done = this.call("ftFit"); let run = true; done.finally(() => { run = false; }).catch(() => {});
        while (run) { const s = await this.call("ftStep"); part(n / all * 0.5 + Math.min(1, s / FIT) * 0.5, "学習しています"); await new Promise(r => setTimeout(r, 300)); }
        await done;
      }
      const sum = [0, 1].map(() => this.names.map(() => [0, 0, 0]));
      for (const x of te) { const r = await this.call("ftEval", {...await load(x), conf: this.conf}); r.forEach((a, i) => a.forEach((v, c) => v.forEach((z, k) => { sum[i][c][k] += z; }))); part(++n / all * 0.5 + 0.5, "更新前と比べています"); }
      const f1 = a => { const [g, h, p] = a.reduce((s, v) => s.map((x, i) => x + v[i]), [0, 0, 0]); return g + p ? 2 * h / (g + p) : 0; };
      const [b, a] = sum.map(f1), info = {n: tr.length, hold: te.length, before: sum[0], after: sum[1], f1: [b, a], names: this.names, better: a > b + 0.005,
        classes: this.names.filter((x, c) => tr.some(t => conv(t.boxes).some(z => z[0] === c))), at: Date.now()};
      if (!info.better) { await this.call("ftEnd"); return info; }
      const head = await this.call("ftApply"), base = this.name; this.info = info; this.untrained = this.untrained.filter(n => !info.classes.includes(n));
      await DB.put("kv", "patch", {base, head, info});
      return info;
    } catch (e) { this.worker.postMessage({op: "ftStop"}); await this.call("ftEnd").catch(() => {}); throw e; }
  },
  async infer(blob) {
    const r = await this.call("infer", {blob, conf: this.conf});
    this.gpu = r.gpu;
    return r.boxes.map(b => [this.map[b[0]], ...b.slice(1, 5)]).filter(b => b[0] !== null && b[0] !== undefined);
  }
};

/* 「動画名_時刻ms.jpg」から動画名と時刻を取り出す。違う名前なら null */
function shotOf(n) { const m = /^(.+)_(\d{9})ms(?:_det)?(?:_\d+)?\.[^.]+$/.exec(n); return m ? {video: m[1], ms: +m[2]} : null; }
/* 縮小して比べ、同じ場面かどうかを見る */
async function sameScene(a, b) {
  const px = await Promise.all([a, b].map(async x => { const m = await createImageBitmap(x, {resizeWidth: 64, resizeHeight: 36, resizeQuality: "high"}), c = new OffscreenCanvas(64, 36).getContext("2d"); c.drawImage(m, 0, 0); m.close(); return c.getImageData(0, 0, 64, 36).data; }));
  let s = 0; for (let i = 0; i < px[0].length; i++) s += Math.abs(px[0][i] - px[1][i]);
  return s / (64 * 36 * 3) < 4;
}

/* ---- 画像・ラベル・一括推論 ---- */
const Core = {
  store: null, queue: [], current: null, skip: false, finished: 0, errors: 0, done: [], pumping: false,
  frames: new Map(), scanJob: {running: false}, cancel: false, paused: false,

  /* 画像の分類。"done"=確認済み / "skip"=見たが直さなかった / "out"=削除ボタンで外した / 無し=未確認。ファイルは残っている
     touched: 人が枠を直した画像 */
  hidden: {}, touched: {}, hiddenCount: {todo: 0, done: 0, skip: 0, out: 0},
  async touch(names, on) {
    const n = names.filter(x => !!this.touched[x] !== on); if (!n.length) return;
    for (const x of n) if (on) this.touched[x] = 1; else delete this.touched[x];
    await DB.put("kv", this.hiddenKey() + ":touched", this.touched);
  },
  hiddenKey() { return "hidden:" + (this.store.folder ? "dir:" + this.store.name : "browser"); },
  async hide(names, kind) {
    for (const n of names) this.hidden[n] = kind;
    if (kind === "out") { const s = new Set(names); this.queue = this.queue.filter(q => !s.has(q[0])); }
    await DB.put("kv", this.hiddenKey(), this.hidden);
  },
  async unhide(names, kind) {
    const n = names.filter(x => x in this.hidden && (!kind || this.hidden[x] === kind));
    for (const x of n) delete this.hidden[x];
    if (n.length) await DB.put("kv", this.hiddenKey(), this.hidden);
    return n.length;
  },
  /* 動画ごとにまとめ、その中は時刻順。動画から作ったものではない画像は最後 */
  async listAll() {
    const [im, lb] = await Promise.all([this.store.images(), this.store.labels()]), have = new Set(lb);
    return im.map(n => [n, have.has(stemOf(n)), shotOf(n)]).sort((a, b) => !a[2] - !b[2] || (a[2] ? byName(a[2].video, b[2].video) || a[2].ms - b[2].ms : 0) || byName(a[0], b[0]));
  },
  /* view: "todo"=まだ確認していない / "done"=確認済み */
  async list(view) {
    const c = {todo: 0, done: 0, skip: 0, out: 0}, out = [];
    for (const f of await this.listAll()) { const k = this.hidden[f[0]] || "todo"; c[k]++; if (k === view) out.push(f); }
    this.hiddenCount = c;
    return out;
  },
  /* 書き出す画像。削除ボタンで外したものは含めない。
     boxed: enemy / head / ally の枠があるものだけ、done: 確認済みだけ、human: 人が枠を直したものだけ */
  async exportable({boxed, done, human} = {}) {
    const out = [];
    for (const [n, lab] of await this.listAll()) {
      const k = this.hidden[n];
      if (!lab || k === "out" || (done && k !== "done") || (human && !this.touched[n])) continue;
      if (boxed && !/^\s*[012]\s/m.test(await this.store.label(stemOf(n)) || "")) continue;
      out.push(n);
    }
    return out;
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
  /* 動画から撮った画像。前に同じ場面を低い画質で保存していたら、ラベルはそのままで画像だけ良いものに替える */
  async addShot(name, blob) {
    name = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
    const old = await this.store.image(name);
    if (old && await sameScene(old, blob)) {
      if (blob.size > old.size * 1.02) { await this.store.putImage(name, blob); this.frames.delete(name); }
      return {name, added: false};
    }
    return this.addImage(name, blob);
  },
  async remove(name) {
    this.queue = this.queue.filter(q => q[0] !== name);
    this.frames.delete(name);
    await this.store.remove(name); await this.unhide([name]); await this.touch([name], false);
  },
  cancelQueue() { this.queue = []; if (this.current) this.skip = true; this.frames.clear(); },
  async setStore(s) { this.cancelQueue(); this.store = s; this.hidden = await DB.get("kv", this.hiddenKey()) || {}; this.touched = await DB.get("kv", this.hiddenKey() + ":touched") || {}; },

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
          await this.touch([name], false); this.done.push(name);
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

  /* 学習に使える確認済みの画像。5枚に1枚は、効果を確かめるために取っておく */
  async lessons() {
    const names = (await this.exportable({done: true})), out = [];
    for (const n of names) {
      const t = await this.store.label(stemOf(n)); let h = 7; for (const c of n) h = (h * 31 + c.charCodeAt(0)) % 9973;
      out.push({key: n, h, text: t, blob: async () => (await this.frame(n)).blob});
    }
    out.sort((a, b) => a.h - b.h); out.forEach((x, i) => { x.hold = i % 5 === 2; });
    return out;
  },
  /* 書き出した ZIP（images / labels / data.yaml）を読み込み、確認済みとして足す */
  async importDataset(blob, progress) {
    const z = await readZip(blob), keys = [...z.keys()].filter(k => !k.includes("__MACOSX")), imgs = keys.filter(k => IMG_RE.test(k)), lab = new Map(keys.filter(k => /\.txt$/i.test(k)).map(k => [stemOf(k.split("/").pop()), k]));
    const yk = keys.find(k => /data\.ya?ml$/.test(k)); let map = null;
    if (yk) {                                       // クラスの番号が違うデータは、名前を見てこのツールの番号に直す
      const y = await z.get(yk).text(), list = [...y.matchAll(/^\s+(\d+)\s*:\s*['"]?([^'"\n#]+)/gm)].map(m => [+m[1], m[2]]), inl = /names\s*:\s*\[([^\]]*)\]/.exec(y), dash = y.includes("names:") ? [...y.slice(y.indexOf("names:")).matchAll(/^\s*-\s*['"]?([^'"\n#]+)/gm)].map(m => m[1]) : [];
      const names = list.length ? list : (inl ? inl[1].split(",") : dash).map((n, i) => [i, n.replace(/['"]/g, "")]);
      if (names.length) map = new Map(names.map(([i, n]) => [i, mapClass(n)]));
    }
    const got = []; let same = 0;
    for (const [i, k] of imgs.entries()) {
      const base = k.split("/").pop(), l = lab.get(stemOf(base)); if (!l) continue;
      const text = (await z.get(l).text()).split(/\r?\n/).map(s => { const m = /^\s*(\d+)(\s.*)$/.exec(s); if (!m) return ""; const c = map ? map.get(+m[1]) : +m[1]; return c === null || c === undefined ? "" : c + m[2] + "\n"; }).join("");
      const type = /png$/i.test(base) ? "image/png" : /bmp$/i.test(base) ? "image/bmp" : "image/jpeg", r = await this.addImage(base, new Blob([z.get(k)], {type}));
      if (!r.added && this.hidden[r.name] === "done") { same++; continue; }        // もう確認済みのものは、いまの枠を優先する
      await this.store.putLabel(stemOf(r.name), text); got.push(r.name); progress(i + 1, imgs.length);
    }
    if (!got.length && !same) throw new Error("画像とラベルの組が見つかりません。「画像とラベルを書き出す…」の ZIP か、同じ形（images と labels）の ZIP を選んでください");
    await this.hide(got, "done"); await this.touch(got, true);
    return {added: got.length, same};
  },

  /* ---- 学習用データの書き出し（ZIP） ---- */
  async exportZip(files, progress) {
    files = files.slice();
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
  },
  /* 選んだフォルダの images と labels にコピーする */
  async exportDir(dir, files, progress) {
    const to = await DirStore.open(dir);
    if (this.store.folder && await to.img.isSameEntry(this.store.img)) throw new Error("いまの保存先と同じフォルダです。別のフォルダを選んでください");
    for (const [i, n] of files.entries()) {
      await to.putImage(n, await this.store.image(n)); await to.putLabel(stemOf(n), await this.store.label(stemOf(n)));
      progress(i + 1, files.length);
    }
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

/* ZIP を読む。書き出したものを一度展開して圧縮しなおした ZIP でも読めるようにしてある */
async function readZip(blob) {
  const u8 = new Uint8Array(await blob.arrayBuffer()), v = new DataView(u8.buffer), out = new Map(), bad = () => new Error("ZIP ファイルとして読めません");
  let e = u8.length - 22; while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw bad();
  let p = v.getUint32(e + 16, true);
  for (let i = v.getUint16(e + 10, true); i > 0; i--) {
    if (p + 46 > u8.length || v.getUint32(p, true) !== 0x02014b50) throw bad();
    const how = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true), nl = v.getUint16(p + 28, true), at = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl)), from = at + 30 + v.getUint16(at + 26, true) + v.getUint16(at + 28, true), raw = u8.subarray(from, from + size);
    if (how === 0) out.set(name, new Blob([raw]));
    else if (how === 8) out.set(name, await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob());
    p += 46 + nl + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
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
