"use strict";
/* 動画の読み込みとキルバナーの検知。1コマずつ正確に取り出すため、<video> ではなく WebCodecs（Mediabunny）を使う */
const SLIDERS = [
  ["threshold", "一致しきい値", 0.30, 0.99, 0.01, 2, ""],
  ["diff_threshold", "変化量しきい値", 0.005, 0.30, 0.005, 3, ""],
  ["lead", "何秒前を保存するか", 0, 2, 0.05, 2, " 秒"],
  ["cooldown", "連続検知を無視", 0, 5, 0.1, 1, " 秒"]];
const VCFG_DEFAULT = {threshold: 0.75, diff_threshold: 0.06, lead: 0.5, cooldown: 1.5, region: [0.36, 0.03, 0.28, 0.16], banner: null};
const newCanvas = (w, h, read) => { const c = new OffscreenCanvas(w, h); return [c, c.getContext("2d", {willReadFrequently: !!read})]; };

function toGray(px) {
  const g = new Uint8Array(px.length / 4);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) g[i] = (px[p] * 4899 + px[p + 1] * 9617 + px[p + 2] * 1868 + 8192) >> 14;
  return g;
}
/* 面積平均の縮小（cv2.INTER_AREA 相当） */
function shrink({d, w, h}, nw, nh) {
  const axis = (n, src) => Array.from({length: n}, (_, i) => {
    const a = i * src / n, b = (i + 1) * src / n, out = [];
    for (let k = Math.floor(a); k < Math.min(src, Math.ceil(b - 1e-9)); k++) out.push([k, (Math.min(b, k + 1) - Math.max(a, k)) * n / src]);
    return out;
  });
  const X = axis(nw, w), Y = axis(nh, h), tmp = new Float32Array(nw * h), o = new Uint8Array(nw * nh);
  for (let y = 0; y < h; y++) for (let x = 0; x < nw; x++) { let s = 0; for (const [k, f] of X[x]) s += d[y * w + k] * f; tmp[y * nw + x] = s; }
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) { let s = 0; for (const [k, f] of Y[y]) s += tmp[k * nw + x] * f; o[y * nw + x] = Math.round(s); }
  return {d: o, w: nw, h: nh};
}

/* バナー画像との一致度（cv2.matchTemplate の TM_CCOEFF_NORMED の最大値と同じもの）。
   縮小画像で候補を探し、元の大きさで測りなおす */
class Matcher {
  constructor(tpl) { this.src = tpl; this.key = ""; }
  prepare(w, h) {
    if (this.key === w + "x" + h) return;
    this.key = w + "x" + h;
    const s = Math.min(1, w / this.src.w, h / this.src.h);
    this.full = this.stat(s < 1 ? shrink(this.src, Math.max(1, Math.trunc(this.src.w * s)), Math.max(1, Math.trunc(this.src.h * s))) : this.src);
    const {w: tw, h: th} = this.full;
    this.f = clamp(Math.floor(Math.min(Math.sqrt(tw * th / 1000), Math.min(tw, th) / 6)), 1, 12);
    if (this.f > 1) this.small = this.stat(shrink(this.full, Math.floor(tw / this.f), Math.floor(th / this.f)));
  }
  stat(t) {
    let m = 0, v = 0; for (const x of t.d) m += x; m /= t.d.length;
    const z = new Float32Array(t.d.length); t.d.forEach((x, i) => { z[i] = x - m; v += z[i] * z[i]; });
    return {...t, z, v};
  }
  at(img, t, ox, oy) {
    let s = 0, q = 0, c = 0;
    for (let y = 0, k = 0; y < t.h; y++) for (let x = 0, p = (oy + y) * img.w + ox; x < t.w; x++, k++, p++) { const g = img.d[p]; s += g; q += g * g; c += g * t.z[k]; }
    const v = q - s * s / t.d.length;
    return v < 1 || t.v < 1 ? 0 : clamp(c / Math.sqrt(v * t.v), -1, 1);
  }
  score(img, cut = -1) {
    this.prepare(img.w, img.h);
    const F = this.full, f = this.f, mx = img.w - F.w, my = img.h - F.h;
    if (f === 1) { let b = -1; for (let y = 0; y <= my; y++) for (let x = 0; x <= mx; x++) b = Math.max(b, this.at(img, F, x, y)); return b; }
    const im = shrink(img, Math.floor(img.w / f), Math.floor(img.h / f)), S = this.small, c = [];
    for (let y = 0; y <= im.h - S.h; y++) for (let x = 0; x <= im.w - S.w; x++) c.push([this.at(im, S, x, y), x, y]);
    c.sort((a, b) => b[0] - a[0]);
    if (!c.length) c.push([0, 0, 0]);
    if (c[0][0] < cut) return c[0][0];             // 明らかに違うコマは測りなおさない
    const peaks = [];
    for (const p of c) { if (peaks.length >= 2) break; if (!peaks.some(q => Math.abs(q[1] - p[1]) < 2 && Math.abs(q[2] - p[2]) < 2)) peaks.push(p); }
    let best = -1;
    for (const [, px, py] of peaks) {
      const cx = clamp(Math.round(px * img.w / im.w), 0, mx), cy = clamp(Math.round(py * img.h / im.h), 0, my);
      let b = -2, bx = cx, by = cy;
      const probe = (x, y) => { if (x < 0 || y < 0 || x > mx || y > my) return; const v = this.at(img, F, x, y); if (v > b) { b = v; bx = x; by = y; } };
      for (let y = cy - f; y <= cy + f; y += 2) for (let x = cx - f; x <= cx + f; x += 2) probe(x, y);
      const x0 = bx, y0 = by;
      for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) if (x || y) probe(x0 + x, y0 + y);
      best = Math.max(best, b);
    }
    return best;
  }
}

class Detector {
  constructor(cfg, tpl) {
    this.region = cfg.region; this.m = tpl ? new Matcher(tpl) : null; this.prev = null;
    this.threshold = tpl ? cfg.threshold : cfg.diff_threshold;
  }
  static rect(r, w, h) {
    const x1 = clamp(Math.round(r[0] * w), 0, w - 1), y1 = clamp(Math.round(r[1] * h), 0, h - 1);
    return [x1, y1, clamp(Math.round((r[0] + r[2]) * w), x1 + 1, w) - x1, clamp(Math.round((r[1] + r[3]) * h), y1 + 1, h) - y1];
  }
  gray(s) {
    const [x, y, w, h] = Detector.rect(this.region, s.displayWidth, s.displayHeight);
    if (!this.c || this.c[0].width !== w || this.c[0].height !== h) this.c = newCanvas(w, h, true);
    s.draw(this.c[1], x, y, w, h, 0, 0, w, h);
    return {d: toGray(this.c[1].getImageData(0, 0, w, h).data), w, h};
  }
  score(s, cut) {
    const g = this.gray(s);
    if (this.m) return this.m.score(g, cut);
    const p = this.prev; this.prev = g;
    if (!p || p.d.length !== g.d.length) return 0;
    let t = 0; for (let i = 0; i < g.d.length; i++) t += Math.abs(g.d[i] - p.d[i]);
    return t / g.d.length / 255;
  }
}

class Movie {
  static async open(file) {
    const M = Mediabunny, m = new Movie(); m.file = file;
    const mp4 = "。OBS や HandBrake などで mp4（H.264）に変換すると使えます";
    let tr;
    try {
      m.input = new M.Input({formats: M.ALL_FORMATS, source: new M.BlobSource(file)});
      tr = await m.input.getPrimaryVideoTrack();
    } catch (e) { throw new Error(`${file.name} はブラウザで開けない形式です` + mp4); }
    if (!tr) throw new Error(`${file.name} に映像がありません`);
    if (!self.VideoDecoder) throw new Error("このブラウザは動画の解析に対応していません。新しい Chrome か Edge を使ってください");
    if (!await tr.canDecode()) throw new Error(`${file.name} の映像形式（${await tr.getCodec() || "不明"}）はこのブラウザで再生できません` + mp4);
    m.sink = new M.VideoSampleSink(tr);
    m.first = await tr.getFirstTimestamp();
    m.dur = Math.max(0, await tr.computeDuration() - m.first);
    m.fps = (await tr.computePacketStats(120)).averagePacketRate || 30;
    m.total = Math.max(1, Math.round(m.dur * m.fps));
    m.pos = -1; m.it = null;
    return m;
  }
  async drop() { const it = this.it; this.it = null; if (it) await it.return(); }
  /* n 番目のコマ。続きなら順に読み、飛んだときだけ頭出しする。無ければ null */
  async get(n) {
    if (n !== this.pos + 1 || !this.it) {
      await this.drop();
      this.it = this.sink.samples(this.first + Math.max(0, (n - 0.5) / this.fps));
    }
    const r = await this.it.next();
    if (r.done) { this.it = null; this.pos = -1; return null; }
    this.pos = n;
    return r.value;
  }
  async close() { await this.drop(); this.input.dispose(); }
}

const Videos = {
  files: [], banners: [], cfg: {...VCFG_DEFAULT}, tpl: new Map(), movie: null, det: null, shown: -1, lock: Promise.resolve(),

  async init() {
    try { this.cfg = {...VCFG_DEFAULT, ...JSON.parse(localStorage.getItem("vcfg") || "{}")}; } catch (e) { /* 既定値のまま */ }
    this.bannerData = await DB.get("kv", "banners") || {};
  },
  banner() {
    const names = Object.keys(this.bannerData), w = this.cfg.banner;
    return w === "" ? "" : names.includes(w) ? w : names[0] || "";
  },
  state() {
    return {files: this.files.map(f => [f.name, f.size]), banners: Object.keys(this.bannerData), banner: this.banner(),
      cfg: {...this.cfg}, defaults: VCFG_DEFAULT, sliders: SLIDERS};
  },
  setCfg(d) {
    Object.assign(this.cfg, d); this.det = null;
    try { localStorage.setItem("vcfg", JSON.stringify(this.cfg)); } catch (e) { /* 保存できなくても続ける */ }
    return this.state();
  },
  addVideo(f) {
    const same = this.files.some(x => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified);
    if (!same) this.files.push(f);
    this.files.sort((a, b) => byName(a.name, b.name));
    return same;
  },
  async addBanner(name, blob) {
    const b = await createImageBitmap(blob).catch(() => { throw new Error("画像を読めません: " + name); }); b.close();
    this.bannerData[name] = blob; this.tpl.delete(name);
    await DB.put("kv", "banners", this.bannerData);
    return this.setCfg({banner: name});
  },
  async template() {
    const n = this.banner();
    if (!n) return null;
    if (!this.tpl.has(n)) {
      const b = await createImageBitmap(this.bannerData[n]), [, c] = newCanvas(b.width, b.height, true);
      c.drawImage(b, 0, 0);
      this.tpl.set(n, {d: toGray(c.getImageData(0, 0, b.width, b.height).data), w: b.width, h: b.height});
    }
    return this.tpl.get(n);
  },

  /* プレビュー。同時に1つだけ動かす */
  preview(file, n, late) {
    const p = this.lock.then(() => this._preview(file, n, late));
    this.lock = p.catch(() => {});
    return p;
  },
  async _preview(file, n, late) {
    if (!this.movie || this.movie.file !== file) {
      if (this.movie) { const m = this.movie; this.movie = null; await m.close(); }
      this.movie = await Movie.open(file);
    }
    const m = this.movie, fresh = !this.det;
    if (fresh) this.det = new Detector(this.cfg, await this.template());
    const det = this.det;
    if (!det.m && (fresh || n !== m.pos + 1)) {     // 変化量の判定は、1つ前のコマから数える
      det.prev = null;
      if (n > 0) { const s = await m.get(n - 1); if (s) { det.prev = det.gray(s); s.close(); } }
    }
    let s = await m.get(n);
    while (s && late > 0 && det.m) { s.close(); s = await m.get(++n); late--; }   // 再生が遅れたらコマを飛ばす
    if (!s) return null;
    const score = det.score(s), w = s.displayWidth, h = s.displayHeight, k = Math.min(1, 1280 / w);
    const W = Math.round(w * k), H = Math.round(h * k);
    if (!this.view || this.view[0].width !== W || this.view[0].height !== H) this.view = newCanvas(W, H);
    s.draw(this.view[1], 0, 0, W, H); s.close();
    return {n, img: this.view[0], score, thr: det.threshold, fps: m.fps, total: m.total};
  },
  async makeBanner(file, n) {
    const p = this.lock.then(async () => {
      const m = this.movie, s = m && m.file === file ? await m.get(n) : null;
      if (!s) throw new Error("このコマを読めません");
      const [x, y, w, h] = Detector.rect(this.cfg.region, s.displayWidth, s.displayHeight), [c, g] = newCanvas(w, h);
      s.draw(g, x, y, w, h, 0, 0, w, h); s.close();
      return c.convertToBlob({type: "image/png"});
    });
    this.lock = p.catch(() => {});
    const blob = await p;
    let i = 1; while (this.bannerData[`banner_${i}.png`]) i++;
    return this.addBanner(`banner_${i}.png`, blob);
  },

  /* 解析。見つけたコマの lead 秒前を画像にする */
  async scan(list) {
    if (Core.scanJob.running) throw new Error("いま解析中です");
    const tpl = await this.template(), cfg = {...this.cfg}, store = Core.store;
    const job = Core.scanJob = {running: true, no: 1, count: list.length, name: list[0].name, pos: 0, total: 0, saved: 0, error: "", cancelled: false};
    Core.cancel = false;
    (async () => {
      for (const [i, f] of list.entries()) {
        Object.assign(job, {no: i + 1, name: f.name, pos: 0, total: 0});
        try { await this.scanOne(f, new Detector(cfg, tpl), cfg, job, store); }
        catch (e) { console.warn(e); job.error = e.message || String(e); if (Core.store !== store) break; }
        if (Core.cancel) break;
      }
      job.cancelled = Core.cancel; job.running = false;
    })();
  },
  async scanOne(file, det, cfg, job, store) {
    const m = await Movie.open(file);
    job.total = m.total;
    let last = -1e9, breath = performance.now();
    try {
      for await (const s of m.sink.samples()) {
        const t = s.timestamp - m.first, score = det.score(s, det.threshold - 0.25);
        s.close(); job.pos++;
        if (score >= det.threshold && t - last >= cfg.cooldown - 1e-6) {
          last = t;
          const p = await m.sink.getSample(m.first + Math.max(0, t - cfg.lead) + 1e-6);
          if (p) {
            const [c, g] = newCanvas(p.displayWidth, p.displayHeight);
            p.draw(g, 0, 0); const ts = p.timestamp - m.first; p.close();
            const blob = await c.convertToBlob({type: "image/jpeg", quality: 0.95});
            if (Core.store !== store) throw new Error("保存先が変わったため止めました");
            const r = await Core.addImage(`${stemOf(file.name)}_${String(Math.round(ts * 1000)).padStart(9, "0")}ms.jpg`, blob);
            job.saved++;
            if (Model.name && await store.label(stemOf(r.name)) === null) Core.enqueue([r.name], false);
          }
        }
        if (Core.cancel) break;
        if (performance.now() - breath > 12) { await new Promise(r => setTimeout(r)); breath = performance.now(); }  // 画面を固めない
      }
    } finally { await m.close(); }
  }
};
