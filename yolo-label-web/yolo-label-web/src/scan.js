"use strict";
/* 動画の高速な見回り。
   1) バナーの範囲だけを 0.1 秒おきに調べる。動画は約20秒ごとに区切り、GPU で読む係と CPU で読む係が同時に進める
   2) 見つけた時刻のまわりだけ1コマずつ見て、出はじめを正確に決め、その少し前の1コマを取り出す（video.js の shootHit）
   ワーカーで動かすので、別のタブやゲームを前に出していても遅くならない。 */
function scanMain() {
  const movies = new Map(); let paused = false, cancel = 0;
  /* コマのうち必要な範囲だけをメモリに写す。画面全体を GPU から読み戻すより何倍も速い。
     描き方（色の変換と縮小）は元のコマと同じになるので、判定の値は変わらない */
  async function crop(s, region) {
    const f = s.toVideoFrame();
    try {
      const v = f.visibleRect; if (!f.format || s.rotation || v.width !== s.displayWidth || v.height !== s.displayHeight) return null;
      const [x, y, w, h] = Detector.rect(region, v.width, v.height), x0 = x & ~1, y0 = y & ~1, W = (x + w - x0 + 1) & ~1, H = (y + h - y0 + 1) & ~1;
      if (x0 + W > v.width || y0 + H > v.height) return null;
      const rect = {x: v.x + x0, y: v.y + y0, width: W, height: H}, buf = new Uint8Array(f.allocationSize({rect})), layout = await f.copyTo(buf, {rect});
      const c = new VideoFrame(buf, {format: f.format, codedWidth: W, codedHeight: H, timestamp: 0, layout, colorSpace: f.colorSpace.toJSON()});
      return {displayWidth: v.width, displayHeight: v.height, draw: (g, sx, sy, sw, sh, dx, dy, dw, dh) => g.drawImage(c, sx - x0, sy - y0, sw, sh, dx, dy, dw, dh), close: () => c.close()};
    } catch (e) { return null; } finally { f.close(); }
  }
  async function movie(id, file) {
    if (!movies.has(id)) {
      for (const [k, m] of movies) { movies.delete(k); await m.close(); }
      movies.set(id, await Movie.open(file, self.soft));
    }
    return movies.get(id);
  }
  function detector(d) {
    if (d.kind === "learn") { Learn.model = d.model; return {score: s => Learn.score(s)}; }
    return new Detector(d.cfg, d.tpl);
  }
  onmessage = async e => {
    const q = e.data;
    if (q.op === "pause") { paused = q.on; return; }
    if (q.op === "cancel") { cancel = q.upto; return; }
    try {
      const m = await movie(q.movie, q.file), det = q.det && detector(q.det), out = []; let next = q.a, tick = performance.now(), size = q.size;
      for await (const s of m.sink.samples(m.first + q.a, m.first + q.b)) {
        const t = s.timestamp - m.first;
        if (t >= q.a - 1e-6 && t >= next - 1e-6) {
          const c = await crop(s, det ? q.det.kind === "learn" ? q.det.model.region : q.det.cfg.region : q.region), z = c || s;
          if (det) out.push([t, det.score(z, q.cut)]);
          else { size = size || featSize(q.region, s.displayWidth, s.displayHeight); out.push([t, Learn.readSample(z, q.region, size)]); }
          if (c) c.close();
          next = q.step ? Math.max(next + q.step, t + q.step / 2) : 0;
        }
        s.close();
        if (performance.now() - tick > 150) { tick = performance.now(); postMessage({id: q.id, at: t - q.a}); await new Promise(r => setTimeout(r)); }
        while (paused && q.id > cancel) await new Promise(r => setTimeout(r, 60));
        if (q.id <= cancel) break;
      }
      postMessage({id: q.id, ok: out, size}, det ? [] : out.map(o => o[1].buffer));
    } catch (x) { postMessage({id: q.id, err: String(x && x.message || x)}); }
  };
}

const Scan = {
  workers: null, id: 0, wait: new Map(), url: null,
  /* 部品を1つの文字列にまとめてワーカーを作る（ダブルクリックで開いたときも動くように） */
  async start() {
    if (this.workers) return;
    if (!self.PACK || !PACK.mb) await loadScript("assets/mb.js");
    const lib = new TextDecoder().decode(await unpack("mb"));
    const parts = [lib, `const clamp=${clamp},newCanvas=${newCanvas},dot=${dot},CELL=${CELL},BINS=${BINS},CELL_F=${CELL_F};`,
      toGray, shrink, Matcher, EdgeMatcher, Detector, Movie, featSize, features,
      `const Learn={model:null,c:null,${Learn.canvas},${Learn.read},${Learn.readSample},${Learn.score}};`, `(${scanMain})();`];
    const make = soft => URL.createObjectURL(new Blob([`self.soft=${soft};\n`, parts.join("\n;\n")], {type: "text/javascript"}));
    this.url = {hard: make(false), soft: make(true)};
    // GPU で読む係は2つで頭打ち。CPU に余裕があれば、CPU で読む係を足す
    const cores = navigator.hardwareConcurrency || 4, crew = [...Array(cores >= 4 ? 2 : 1).fill(false), ...Array(clamp(Math.floor((cores - 4) / 5), 0, 4)).fill(true)];
    this.workers = crew.map(soft => {
      const w = new Worker(soft ? this.url.soft : this.url.hard);
      w.onmessage = e => { const d = e.data, p = this.wait.get(d.id); if (!p) return; if (d.at !== undefined) return p.at(d.at); this.wait.delete(d.id); d.err === undefined ? p.ok(d) : p.ng(new Error(d.err)); };
      w.onerror = e => { for (const p of this.wait.values()) p.ng(new Error(e.message || "解析の部品を起動できません")); this.wait.clear(); };
      return w;
    });
  },
  tell(m) { for (const w of this.workers || []) w.postMessage(m); },
  pause(on) { Core.paused = on; this.tell({op: "pause", on}); },
  cancel() { this.tell({op: "cancel", upto: this.id}); this.pause(false); },
  /* files を順に調べ、結果を時刻順に onPart(ファイル番号, Movie, [[t, 値], ...], 最後の区切りか) へ渡す。
     opt: {step, det} または {step, region}（特徴を集める） */
  async run(files, opt, onPart, onTime, stopped) {
    await this.start();
    const movies = [], tasks = [], ready = new Map(); let next = 0, flushed = 0, total = 0, err = null, size = null;
    const SEC = 20;
    // 区切りはキーフレームに合わせる（途中から始めると、その前を読みなおす分だけ遅くなるため）
    const plan = (async () => {
      for (const [i, f] of files.entries()) {
        if (stopped()) break;
        let m; try { m = await Movie.open(f); } catch (e) { tasks.push({i, bad: e}); continue; }
        movies.push(m); total += m.dur; let a = 0;
        while (a < m.dur - 1e-3 && !stopped()) {
          let b = Math.min(m.dur, a + SEC);
          if (b < m.dur) { const k = await m.keyBefore(b); if (k > a + 4) b = k; }
          tasks.push({i, m, a, b, end: b >= m.dur - 1e-3}); a = b;
        }
      }
    })();
    let planned = false; plan.then(() => { planned = true; }, e => { err = e; planned = true; });
    let done = 0; const live = new Map(), show = () => { let s = done; for (const v of live.values()) s += v; onTime(s, total, planned); };
    const flush = async () => { while (ready.has(flushed)) { const r = ready.get(flushed); ready.delete(flushed); flushed++; await onPart(...r); } };
    let chain = Promise.resolve();
    const loop = async w => {
      while (!err && !stopped()) {
        if (next >= tasks.length) { if (planned) break; await Promise.race([plan.catch(() => {}), new Promise(r => setTimeout(r, 30))]); continue; }
        const n = next++, t = tasks[n];
        if (t.bad) { ready.set(n, [t.i, null, t.bad, true]); chain = chain.then(flush); continue; }
        const id = ++this.id;
        const r = await new Promise((ok, ng) => {
          this.wait.set(id, {ok, ng, at: v => { live.set(id, v); show(); }});
          w.postMessage({id, movie: t.m.key, file: t.m.file, a: t.a, b: t.end ? t.b + 10 : t.b, size, ...opt});
        }).then(r => r, e => ({fail: e}));
        live.delete(id); done += t.b - t.a; show(); size = size || r.size;
        ready.set(n, r.fail ? [t.i, t.m, r.fail, t.end] : [t.i, t.m, r.ok, t.end]); chain = chain.then(flush);
      }
    };
    try { await Promise.all(this.workers.map(loop)); await plan; await chain; if (err) throw err; } finally { this.tell({op: "pause", on: false}); }
    return {movies, size};
  }
};
