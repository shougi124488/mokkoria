"use strict";
/* キルバナーの機械学習。範囲の中の「輪郭の向き」と色を特徴にして、あり / なし を見分ける線形の分類器（SVM）を学習する。
   明るさではなく輪郭の向きを見るので、背景が明るくても暗くても同じバナーとして扱える。
   学習データは画面全体を縮小して持っておくので、範囲を変えても学習しなおせる。 */
const CELL = 8, BINS = 12, CELL_F = BINS + 3;

function featSize(region, w, h) {
  const a = (region[2] * w) / (region[3] * h), r = v => clamp(Math.round(v / CELL) * CELL, 2 * CELL, 40 * CELL);
  const fw = r(Math.sqrt(10240 * a));
  return [fw, r(fw / a)];
}
function features(px, w, h) {
  const n = w * h, g = new Float32Array(n), cx = w / CELL, cy = h / CELL, hist = new Float32Array(cx * cy * BINS), out = new Float32Array(cx * cy * CELL_F + 1);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = px[p], gr = px[p + 1], b = px[p + 2], c = ((i / w | 0) / CELL | 0) * cx + ((i % w) / CELL | 0), o = c * CELL_F + BINS;
    g[i] = 0.299 * r + 0.587 * gr + 0.114 * b;
    out[o] += (r - gr) / 255; out[o + 1] += ((r + gr) / 2 - b) / 255; out[o + 2] += Math.max(r, gr, b) - Math.min(r, gr, b) > 60 ? 1 : 0;
  }
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, dx = g[i + 1] - g[i - 1], dy = g[i + w] - g[i - w], m = Math.sqrt(dx * dx + dy * dy);
    if (m < 2) continue;
    const t = (Math.atan2(dy, dx) / (2 * Math.PI) + 1) * BINS, k = Math.floor(t), f = t - k, c = ((y / CELL | 0) * cx + (x / CELL | 0)) * BINS;
    hist[c + k % BINS] += m * (1 - f); hist[c + (k + 1) % BINS] += m * f;
  }
  // まわりの強さで割って、薄い輪郭も濃い輪郭も同じ大きさにそろえる
  const e = new Float32Array(cx * cy);
  for (let c = 0; c < e.length; c++) for (let k = 0; k < BINS; k++) e[c] += hist[c * BINS + k] ** 2;
  for (let y = 0; y < cy; y++) for (let x = 0; x < cx; x++) {
    let s = 0;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { const u = x + i, v = y + j; if (u >= 0 && u < cx && v >= 0 && v < cy) s += e[v * cx + u]; }
    const q = 1 / Math.sqrt(s / 3 + 400), c = y * cx + x;
    for (let k = 0; k < BINS; k++) out[c * CELL_F + k] = Math.min(0.6, hist[c * BINS + k] * q);
    for (let k = 0; k < 3; k++) out[c * CELL_F + BINS + k] *= 0.5 / (CELL * CELL);
  }
  out[out.length - 1] = 1;
  return out;
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
/* L2 損失の線形 SVM（双対座標降下法）。枚数の少ないほうを重く数える */
function svm(X, y, weight) {
  const n = X.length, w = new Float32Array(X[0].length), a = new Float32Array(n), C = 0.5;
  const pos = y.reduce((s, v, i) => s + (v > 0 ? weight[i] : 0), 0), neg = y.reduce((s, v, i) => s + (v > 0 ? 0 : weight[i]), 0);
  const D = y.map((v, i) => 1 / (2 * C * weight[i] * (pos + neg) / (2 * (v > 0 ? pos : neg)))), Q = X.map((x, i) => dot(x, x) + D[i]);
  let seed = 7; const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647, ord = [...X.keys()];
  for (let ep = 0; ep < 60; ep++) {
    for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [ord[i], ord[j]] = [ord[j], ord[i]]; }
    let worst = 0;
    for (const i of ord) {
      const G = y[i] * dot(w, X[i]) - 1 + D[i] * a[i], na = Math.max(0, a[i] - G / Q[i]), d = (na - a[i]) * y[i];
      if (!d) continue;
      worst = Math.max(worst, Math.abs(d)); a[i] = na; const x = X[i]; for (let k = 0; k < w.length; k++) w[k] += d * x[k];
    }
    if (worst < 1e-3) break;
  }
  return w;
}
/* 分類器の値を 0〜1 のスコアに直す（Platt の方法） */
function platt(f, y) {
  const np = y.filter(v => v > 0).length, nn = y.length - np, hi = (np + 1) / (np + 2), lo = 1 / (nn + 2);
  let A = 2, B = 0;
  for (let it = 0; it < 400; it++) {
    let ga = 0, gb = 0, haa = 1e-3, hbb = 1e-3, hab = 0;
    f.forEach((v, i) => {
      const c = 0.5 / (y[i] > 0 ? np : nn) * f.length, p = 1 / (1 + Math.exp(-(A * v + B))), d = c * (p - (y[i] > 0 ? hi : lo)), q = c * p * (1 - p);
      ga += d * v; gb += d; haa += q * v * v; hbb += q; hab += q * v;
    });
    const det = haa * hbb - hab * hab, da = (hbb * ga - hab * gb) / det, db = (haa * gb - hab * ga) / det, k = Math.min(1, 1 / Math.max(Math.abs(da), Math.abs(db), 1e-9));
    A -= da * k; B -= db * k;
    if (Math.abs(da) + Math.abs(db) < 1e-6) break;
  }
  return [Math.max(0.5, A), B];
}

const Learn = {
  list: [], model: null, ready: null, job: {running: false}, cancel: false, thumbs: new Map(),
  async init() {
    this.list = await DB.get("kv", "sidx") || [];
    this.model = await DB.get("kv", "bmodel") || null;
  },
  count(y) { return this.list.filter(s => s.y === y).length; },
  saveIndex() { return DB.put("kv", "sidx", this.list); },
  /* sample は動画の1コマ。画面全体を横 1280 までに縮めて保存する */
  async add(sample, video, t, y) {
    const w = sample.displayWidth, h = sample.displayHeight, k = Math.min(1, 1280 / w), [c, g] = newCanvas(Math.round(w * k), Math.round(h * k));
    g.imageSmoothingQuality = "high"; sample.draw(g, 0, 0, c.width, c.height);
    const old = this.list.find(s => s.v === video && Math.abs(s.t - t) < 0.02);
    if (old) { old.y = y; await this.saveIndex(); return old; }
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    await DB.put("kv", "s:" + id, await c.convertToBlob({type: "image/jpeg", quality: 0.92}));
    const s = {id, y, v: video, t}; this.list.push(s); await this.saveIndex();
    return s;
  },
  async mark(ids, y) { const s = new Set(ids); for (const x of this.list) if (s.has(x.id)) x.y = y; await this.saveIndex(); },
  async removeWhere(fn) {
    const out = this.list.filter(fn); this.list = this.list.filter(s => !fn(s)); await this.saveIndex();
    for (const s of out) { this.thumbs.delete(s.id); await DB.del("kv", "s:" + s.id); }
  },
  async clear() { await this.removeWhere(() => true); this.model = null; await DB.del("kv", "bmodel"); },

  canvas(fw, fh) { if (!this.c || this.c[0].width !== fw || this.c[0].height !== fh) { this.c = newCanvas(fw, fh, true); this.c[1].imageSmoothingQuality = "high"; } return this.c[1]; },
  read(draw, region, w, h, [fw, fh], dx = 0, dy = 0) {
    const g = this.canvas(fw, fh), [x, y, rw, rh] = Detector.rect(region, w, h);
    draw(g, clamp(x + dx * rw / fw, 0, w - rw), clamp(y + dy * rh / fh, 0, h - rh), rw, rh, 0, 0, fw, fh);
    return features(g.getImageData(0, 0, fw, fh).data, fw, fh);
  },
  readSample(s, region, size) { return this.read((g, ...a) => s.draw(g, ...a), region, s.displayWidth, s.displayHeight, size); },
  score(s) { const m = this.model, v = m.A * dot(m.w, this.readSample(s, m.region, m.size)) + m.B; return 1 / (1 + Math.exp(-v)); },

  /* あり / なし を付けた画像から学習する */
  async train(region) {
    const use = this.list.filter(s => s.y !== null), np = use.filter(s => s.y === 1).length, nn = use.length - np;
    if (np < 5 || nn < 5) throw new Error(`学習には「あり」と「なし」がそれぞれ5枚以上必要です（いま あり ${np}・なし ${nn}）`);
    let size = null; const rows = [];
    for (const s of use) {
      const blob = await DB.get("kv", "s:" + s.id); if (!blob) continue;
      const b = await createImageBitmap(blob); size = size || featSize(region, b.width, b.height);
      const draw = (g, ...a) => g.drawImage(b, ...a);
      rows.push({y: s.y === 1 ? 1 : -1, g: s.v + "|" + Math.floor(s.t / 5), x: [[0, 0], [2, 1], [-2, -1]].map(([dx, dy]) => this.read(draw, region, b.width, b.height, size, dx, dy))});
      b.close();
    }
    const fit = R => { const X = [], y = []; for (const r of R) for (const x of r.x) { X.push(x); y.push(r.y); } return svm(X, y, y.map(() => 1)); };
    // 5つに分け、学習に使っていない画像で当たり具合を測る。近い時刻のコマは同じ組に入れる
    const folds = 5, order = {1: new Map(), [-1]: new Map()};
    for (const r of rows) { const m = order[r.y]; if (!m.has(r.g)) m.set(r.g, m.size % folds); r.f = m.get(r.g); }
    const fv = [], fy = [];
    for (let k = 0; k < folds; k++) {
      const tr = rows.filter(r => r.f !== k), te = rows.filter(r => r.f === k);
      if (!te.length || !tr.some(r => r.y > 0) || !tr.some(r => r.y < 0)) continue;
      const w = fit(tr); for (const r of te) { fv.push(dot(w, r.x[0])); fy.push(r.y); }
      await new Promise(r => setTimeout(r));
    }
    const [A, B] = platt(fv, fy), ok = (s, i) => 1 / (1 + Math.exp(-(A * fv[i] + B))) >= 0.5;
    this.model = {w: fit(rows), A, B, region: region.slice(), size, np, nn, n: use.length, stamp: this.stamp(),
      hit: fy.filter((v, i) => v > 0 && ok(v, i)).length, tp: fy.filter(v => v > 0).length, rej: fy.filter((v, i) => v < 0 && !ok(v, i)).length, tn: fy.filter(v => v < 0).length};
    await DB.put("kv", "bmodel", this.model);
    return this.model;
  },
  stamp() { return this.list.filter(s => s.y !== null).map(s => s.id + s.y).join(); },
  /* 範囲が変わっていたら、同じ画像から学習しなおす */
  async ensure(region) {
    if (!this.model) throw new Error("バナーの学習がまだです。「候補を集める」から始めてください");
    if (String(this.model.region) !== String(region)) await this.train(region);
  },

  /* 動画から、バナーが出ていそうな場面と普通の場面を合わせて count 枚集める */
  async collect(files, region, count) {
    const job = this.job = {running: true, name: "", pos: 0, total: 1, note: "場面を調べています"}; this.cancel = false;
    let movies = [];
    try {
      let known = 0; for (const f of files) { const m = await Movie.open(f); known += m.dur; await m.close(); }
      const all = [], ring = []; let who = null;
      const r = await Scan.run(files, {step: Math.max(0.25, known / 6000), region: region.slice()}, (i, m, part) => {
        if (part instanceof Error) throw part;
        if (m !== who) { who = m; ring.length = 0; }
        for (const [t, x] of part) {                 // まだ手がかりが無いときのために「2秒前からの変わりぐあい」も取っておく
          const o = ring.length ? ring[0].x : x; let d = 0; for (let k = 0; k < x.length; k++) d += Math.abs(x[k] - o[k]);
          ring.push({t, x}); while (ring.length > 1 && ring[1].t <= t - 2) ring.shift();
          all.push({m, t, x, c: d, o});
        }
      }, (at, total) => { job.pos = at; job.total = total; }, () => this.cancel);
      movies = r.movies; const size = r.size; job.name = "";
      if (!all.length) return 0;
      const near = (a, v, t, gap) => a.some(p => p.v === v && Math.abs(p.t - t) < gap);
      const pos = this.list.filter(s => s.y === 1);
      if (this.model && String(this.model.region) === String(region)) for (const a of all) a.s = dot(this.model.w, a.x);
      else if (pos.length) {                       // 見本があれば、それに似た順。普通のコマは仮に「なし」とみなす
        const X = [], y = [], q = [];
        for (const s of this.list.filter(s => s.y !== null)) {
          const b = await createImageBitmap(await DB.get("kv", "s:" + s.id));
          X.push(this.read((g, ...a) => g.drawImage(b, ...a), region, b.width, b.height, size)); y.push(s.y === 1 ? 1 : -1); q.push(1); b.close();
        }
        for (let i = 0; i < 300; i++) { X.push(all[Math.floor(i * all.length / 300)].x); y.push(-1); q.push(0.2); }
        const w = svm(X, y, q); for (const a of all) a.s = dot(w, a.x);
      } else {
        // 見本が無いときは「同じ変わり方が、離れた時刻に何度も出てくる」場面を上に置く（バナーは毎回同じ形で出るため）
        const top = []; for (const a of [...all].sort((p, q) => q.c - p.c)) { if (top.length >= 450) break; if (!top.some(b => b.m === a.m && Math.abs(b.t - a.t) < 0.4)) top.push(a); }
        for (const a of top) { const v = a.x.map((x, k) => x - a.o[k]), n = Math.sqrt(dot(v, v)) || 1; a.v = v.map(x => x / n); }
        for (const a of top) { const q = top.filter(b => b.m !== a.m || Math.abs(b.t - a.t) > 4).map(b => dot(a.v, b.v)).sort((x, y) => y - x).slice(0, 6); a.r = q.length ? q.reduce((x, y) => x + y, 0) / q.length : 0; }
        // 出たときと消えたときは変わり方が逆で、どちらも繰り返す。輪郭が増えたほう（出たとき）を優先する
        const ink = x => { let e = 0; for (let k = 0; k < x.length - 1; k++) if (k % CELL_F < BINS) e += x[k]; return e; };
        for (const a of all) a.s = a.r === undefined ? -1 : a.r + (ink(a.x) > ink(a.o) ? 0.15 : 0);
        for (const a of top) delete a.v;
      }
      const picks = [], take = (src, n, gap) => { for (const a of src) { if (n <= 0) break; const v = a.m.file.name; if (near(picks, v, a.t, gap) || near(this.list, v, a.t, 0.3)) continue; picks.push({...a, v}); n--; } };
      take([...all].sort((a, b) => b.s - a.s), Math.round(count * 0.65), 0.7);
      let seed = 11; const rnd = () => (seed = seed * 48271 % 2147483647) / 2147483647;
      take(all.map(a => [rnd(), a]).sort((a, b) => a[0] - b[0]).map(a => a[1]), count - picks.length, 2);
      Object.assign(job, {note: "画像にしています", pos: 0, total: picks.length});
      for (const m of movies) {
        const mine = picks.filter(p => p.m === m).sort((a, b) => a.t - b.t); let i = 0;
        for await (const s of m.sink.samplesAtTimestamps(mine.map(p => m.first + p.t + 1e-6))) { const p = mine[i++]; if (s) { const r = await this.add(s, p.v, p.t, null); r.s = p.s; s.close(); } job.pos++; }
      }
      await this.saveIndex();
      return picks.length;
    } finally { for (const m of movies) await m.close().catch(() => {}); job.running = false; }
  },
  /* 学習データの書き出し。banner.json（設定と学習結果）と、あり / なし に分けた画像 */
  async exportZip(cfg) {
    const use = this.list.filter(s => s.y !== null); if (!use.length) throw new Error("「あり」「なし」を選んだ画像がまだありません");
    const zip = new Zip(), items = [];
    for (const s of use) {
      const b = await DB.get("kv", "s:" + s.id); if (!b) continue;
      const file = `${s.y ? "yes" : "no"}/${s.id}.jpg`; items.push({id: s.id, y: s.y, v: s.v, t: s.t, file}); await zip.add("banner/" + file, b);
    }
    const m = this.model && {...this.model, w: Array.from(this.model.w, v => +v.toPrecision(7))};
    await zip.add("banner/banner.json", JSON.stringify({type: "yolo-label-banner", version: 1, region: cfg.region, threshold: cfg.threshold, items, model: m}));
    return {blob: zip.finish(), n: items.length};
  },
  /* 読み込み。いまの学習データに足す。同じ場面は読み込んだほうの「あり / なし」に合わせる */
  async importZip(blob) {
    const z = await readZip(blob), key = [...z.keys()].find(k => /(^|\/)banner\.json$/.test(k));
    let d = null; try { d = key && JSON.parse(await z.get(key).text()); } catch (e) { /* 下でまとめて断る */ }
    if (!d || d.type !== "yolo-label-banner" || !Array.isArray(d.items) || !Array.isArray(d.region) || d.region.length !== 4 || !d.region.every(v => v >= 0 && v <= 1)) throw new Error("バナーの学習データではありません。「学習データを書き出す」で作った ZIP を選んでください");
    const base = key.slice(0, -"banner.json".length), had = this.list.some(s => s.y !== null); let added = 0;
    for (const s of d.items) {
      const img = z.get(base + s.file); if (!img || (s.y !== 0 && s.y !== 1)) continue;
      const old = this.list.find(o => o.id === s.id || (o.v === s.v && Math.abs(o.t - s.t) < 0.02));
      if (old) { old.y = s.y; continue; }
      const id = /^\w+$/.test(s.id) ? s.id : Math.random().toString(36).slice(2);
      await DB.put("kv", "s:" + id, new Blob([img], {type: "image/jpeg"})); this.list.push({id, y: s.y, v: String(s.v), t: +s.t}); added++;
    }
    await this.saveIndex();
    if (!had && d.model && Array.isArray(d.model.w)) { this.model = {...d.model, w: Float32Array.from(d.model.w), stamp: this.stamp()}; await DB.put("kv", "bmodel", this.model); }
    else if (this.count(1) >= 5 && this.count(0) >= 5) await this.train(d.region);
    return {added, region: d.region, threshold: +d.threshold || 0.5};
  },
  /* 選別画面に出す、範囲のまわりだけの小さな絵 */
  async thumb(s, region) {
    const key = String(region), old = this.thumbs.get(s.id);
    if (old && old.key === key) return old.c;
    const b = await createImageBitmap(await DB.get("kv", "s:" + s.id)), [x, y, w, h] = Detector.rect(region, b.width, b.height), k = Math.min(280 / w, 160 / h);
    const c = document.createElement("canvas"); c.width = Math.max(8, Math.round(w * k)); c.height = Math.max(8, Math.round(h * k));
    const g = c.getContext("2d"); g.imageSmoothingQuality = "high"; g.drawImage(b, x, y, w, h, 0, 0, c.width, c.height); b.close();
    this.thumbs.set(s.id, {key, c});
    return c;
  }
};
class LearnDetector {
  constructor(cfg) { this.m = true; this.threshold = cfg.threshold; this.region = cfg.region; }
  score(s) { return Learn.score(s); }
}
