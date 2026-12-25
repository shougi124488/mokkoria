"use strict";
/* 画面と操作 */
const $ = id => document.getElementById(id);
const cv = $("cv"), ctx = cv.getContext("2d");
let files = [], idx = 0, rows = [];
// いま開いている画像。ready=画像が見える / loaded=枠を編集してよい
let cur = null;
let zoom = 1, vx = 0, vy = 0, cls = 0, headAuto = true;
let drag = null, pan = null, mouse = null, space = false, token = 0;
let curRow = null, tab = "";
let jobSeq = 0, jobTimer = 0, navBusy = false;

const enc = encodeURIComponent;
let msgTimer = 0;
function say(text, sec = 2.5) {
  clearTimeout(msgTimer);
  $("msg").textContent = text; $("msg").className = "msg on";
  msgTimer = setTimeout(() => { $("msg").className = "msg"; $("msg").textContent = ""; }, sec * 1000);
}
function fail(e) {
  clearTimeout(msgTimer);
  $("msg").textContent = e.message; $("msg").className = "msg bad";
}
// safe=true は元に戻せない操作。うっかり Enter で進まないよう「やめる」を選んでおく
function ask(title, body, ok, safe) {
  const d = $("dlg");
  if (d.open) return Promise.resolve(false);
  $("dlgT").textContent = title; $("dlgB").textContent = body; $("dlgOk").textContent = ok;
  d.returnValue = "no"; d.showModal(); (safe ? $("dlgNo") : $("dlgOk")).focus();
  return new Promise(res => d.addEventListener("close", () => res(d.returnValue === "yes"), {once: true}));
}

/* ---- 画像の読み込みと保存 ---- */
function reset(name) {
  return {name, ready: false, loaded: false, img: null, w: 0, h: 0,
          boxes: [], undo: [], edited: false, source: "none"};
}
async function open(i, note) {
  if (!files.length) { cur = null; token++; refresh(); return; }
  idx = (i + files.length) % files.length;
  const name = files[idx][0], my = ++token, c = cur = reset(name);
  drag = null; pan = null;
  history.replaceState(null, "", "#" + enc(name));
  refresh(); markRow();
  try {
    const it = await Core.item(name);
    if (my !== token) return;
    Object.assign(c, {img: it.bmp, w: it.w, h: it.h, ready: true});
    fit();
    if (it.saved) {
      c.boxes = it.boxes; c.source = "saved"; c.loaded = true;
      say(note || `保存済みのラベルを読み込みました（${c.boxes.length} 個）`);
    } else if (Model.name) {
      say("推論しています…", 60); refresh();
      await new Promise(r => setTimeout(r, 120));     // 早送り中は推論しない
      if (my !== token) return;
      let got = null, err = null;
      try { got = await Core.infer(name); } catch (e) { err = e; }
      if (my !== token) return;
      c.loaded = true;
      if (got) { c.boxes = got; c.source = "infer"; say(`推論で枠を描きました（${got.length} 個・未保存）`); }
      else fail(new Error("推論に失敗しました。" + err.message));
    } else {
      c.loaded = true;
      say("ラベルなし。手動で囲んでください");
    }
  } catch (e) { if (my === token) fail(e); }
  refresh();
}
// 戻り値 false = 保存できなかった（画面を移ってはいけない）
async function save(manual) {
  const c = cur;
  if (!c || !c.loaded) return true;
  const force = manual || c.edited;
  if (!force && c.source !== "infer") return true;
  const was = c.boxes;
  try {
    const r = await Core.save(c.name, c.boxes, force);
    if (r.written) {
      setLabeled(c.name);
      if (c.boxes === was) c.edited = false;
      c.source = "saved";
    }
    if (manual) say(`保存しました: ${c.name.replace(/\.[^.]+$/, "")}.txt（${was.length} 個）`);
    refresh();
    return true;
  } catch (e) { fail(new Error("保存できませんでした。" + e.message)); return false; }
}
async function jump(i) {
  if (navBusy || !files.length) return;
  navBusy = true;
  const ok = await save(false);
  navBusy = false;
  if (ok) open(i);
}
const go = d => jump(idx + d);

async function loadState(keep) {
  const before = files.length;
  files = await Core.list();
  buildList();
  if (keep) { const i = files.findIndex(f => f[0] === keep); if (i >= 0) idx = i; }
  if (idx >= files.length) idx = 0;
  return before;
}

/* ---- 編集（枠の配列は毎回作り直す） ---- */
const can = () => cur && cur.loaded;
function change(boxes) {
  cur.undo.push(cur.boxes);
  if (cur.undo.length > 80) cur.undo.shift();
  cur.boxes = boxes; cur.edited = true; refresh(); autosave();
}
// タブを急に閉じても残るように、直した枠は少し待って自動で保存する
let autoTimer = 0;
function autosave() { clearTimeout(autoTimer); autoTimer = setTimeout(() => { if (cur && cur.edited && !drag) save(false); }, 600); }
function addBox(x1, y1, x2, y2) {
  const b = clampBox(x1, y1, x2, y2, cur.w, cur.h), w = b[2] - b[0], h = b[3] - b[1];
  if (w < 3 || h < 3) return;
  const add = [[cls, ...b]];
  if (cls === ENEMY && headAuto) {               // 頭は敵のときだけ自動追加
    const [wr, hr, top] = HEAD_RATIO, hw = Math.max(2, w * wr), hh = Math.max(2, h * hr);
    const x = (b[0] + b[2]) / 2 - hw / 2, y = b[1] + h * top;
    const hb = clampBox(x, y, x + hw, y + hh, cur.w, cur.h);
    if (hb[2] - hb[0] >= 1 && hb[3] - hb[1] >= 1) add.push([HEAD, ...hb]);
  }
  change(cur.boxes.concat(add));
}
// 重なっているときは一番小さい枠を選ぶ
function hit(p) {
  let best = -1, area = Infinity;
  cur.boxes.forEach((b, i) => {
    if (p.x >= b[1] && p.x <= b[3] && p.y >= b[2] && p.y <= b[4]) {
      const a = (b[3] - b[1]) * (b[4] - b[2]);
      if (a <= area) { area = a; best = i; }
    }
  });
  return best;
}
function undo() {
  if (!can() || !cur.undo.length) return;
  cur.boxes = cur.undo.pop(); cur.edited = true; refresh(); autosave(); say("元に戻しました", 1.5);
}
function clearAll() {
  if (!can() || !cur.boxes.length) return;
  change([]); say("枠をすべて消しました（U で戻す）");
}
async function rerun() {
  if (!can()) return;
  if (!Model.name) return say("モデルを読み込んでいます。少し待ってください");
  const c = cur, was = c.boxes;
  say("推論しています…", 60);
  try {
    const got = await Core.infer(c.name);
    if (c !== cur) return;
    if (c.boxes !== was) return say("推論中に枠が変わったため、結果は反映しませんでした");
    change(got); say(`推論しなおしました（${got.length} 個）`);
  } catch (e) { fail(e); }
}
async function highlight() {
  if (!can()) return;
  const c = cur;
  try {
    const r = await Core.highlights(c.name, c.boxes);
    if (c !== cur) return;
    if (!r.found) return say("黄色ハイライトが見つかりませんでした");
    if (!r.boxes.length) return say("新しいハイライトはありませんでした");
    change(c.boxes.concat(r.boxes)); say(`ハイライトを ${r.boxes.length} 個追加しました`);
  } catch (e) { fail(e); }
}

/* ---- まとめて処理 ---- */
async function batch(mode) {
  if (!Model.name) return say("モデルを読み込んでいます。少し待ってください");
  try {
    if (!await save(false)) return;
    if (mode === "all") {
      const n = files.filter(f => f[1]).length;
      if (!files.length) return say("画像がありません");
      if (n && !await ask("全画像を0から推論しますか？",
        `保存済みのラベル ${n} 枚分も、手で直したものを含めて推論結果で上書きします。元には戻せません。`,
        "上書きして推論", true)) return;
    }
    const names = files.filter(f => mode === "all" || !f[1]).map(f => f[0]);
    if (!names.length) return say("ラベルの無い画像はありません");
    Core.enqueue(names, mode === "all");
    say(`${names.length} 枚を推論します`); poll();
  } catch (e) { fail(e); }
}
async function importNew(list) {
  const good = [...list].filter(f => IMG_RE.test(f.name)), bad = list.length - good.length;
  if (!good.length) return bad ? fail(new Error("jpg / png / bmp の画像を選んでください")) : undefined;
  try {
    if (!await save(false)) return;
    const added = [], had = files.length;
    for (const [i, f] of good.entries()) {
      if (i % 10 === 0) say(`画像を追加しています ${i} / ${good.length}`, 600);
      const r = await Core.addImage(f.name, f);
      if (r.added) added.push(r.name);
    }
    await loadState(cur && cur.name);
    if (Model.name) { const no = new Set(files.filter(f => !f[1]).map(f => f[0])); Core.enqueue(added.filter(n => no.has(n)), false); }
    if (!had) await open(0); else { markRow(); refresh(); }
    const skip = list.length - added.length;
    say(`${added.length} 枚を追加しました` + (skip ? `（${skip} 件は同じ画像か、使えない形式でした）` : ""), 5);
    poll();
  } catch (e) { fail(e); }
}
async function removeImage() {
  if (!cur) return;
  const n = cur.name;
  if (!await ask("この画像を削除しますか？", `${n} とそのラベルを${Core.store.folder ? "、PC のフォルダからも" : ""}消します。元には戻せません。`, "削除する", true)) return;
  try { clearTimeout(autoTimer); token++; cur = null; await Core.remove(n); await loadState(); await open(idx); say(n + " を削除しました"); }
  catch (e) { fail(e); }
}
async function wipe() {
  if (!await ask("全部消しますか？", `ブラウザの中の画像 ${files.length} 枚とラベルをすべて消します。元には戻せません。必要なら先に書き出してください。`, "全部消す", true)) return;
  try {
    clearTimeout(autoTimer); token++; cur = null;
    await DB.clear("images"); await DB.clear("labels"); Core.setStore(Core.store);
    await loadState(); await open(0); say("全部消しました");
  } catch (e) { fail(e); }
}
async function reload() {
  try {
    if (!await save(false)) return;
    const before = await loadState(cur && cur.name), n = files.length;
    await open(idx, before === n ? `読み直しました（${n} 枚のまま）` : `読み直しました: ${before} → ${n} 枚`);
  } catch (e) { fail(e); }
}
async function exportAll() {
  try {
    if (!await save(false)) return;
    await loadState(cur && cur.name); refresh();
    const n = files.length, none = files.filter(f => !f[1]).length;
    if (n === none) return say("ラベルを保存した画像がありません");
    if (!await ask("学習用データを書き出しますか？",
      `ラベルのある ${n - none} 枚を train / val（${Math.round(VAL_RATIO * 100)}%）に分け、data.yaml と一緒に ZIP で保存します。`
      + (none ? `\n\nまだラベルを保存していない ${none} 枚は含めません。` : ""),
      "書き出す")) return;
    const r = await Core.exportZip((i, m) => { if (i % 10 === 0) say(`書き出しています ${i} / ${m}`, 600); });
    const a = document.createElement("a"); a.href = URL.createObjectURL(r.blob); a.download = "dataset.zip"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    say(`dataset.zip に書き出しました（train ${r.train} 枚 / val ${r.val} 枚）`, 10);
  } catch (e) { fail(e); }
}
let wasRunning = false, st = {};
async function poll() {
  clearTimeout(jobTimer);
  const j = Core.job(jobSeq);
  jobSeq = j.seq;
  const old = st; st = j;
  await jobsChanged(old, j);
  j.done.forEach(setLabeled);
  // 開いている画像が一括推論で更新されたら表示も入れ替える（編集中なら触らない）
  if (cur && cur.loaded && !cur.edited && j.done.includes(cur.name)) {
    const c = cur;
    try {
      const it = await Core.item(c.name);
      if (c === cur && !c.edited) { c.boxes = it.boxes; c.undo = []; c.source = "saved"; }
    } catch (e) { fail(e); }
  }
  const run = j.left > 0;
  $("job").hidden = !run;
  if (run) {
    $("jobTxt").textContent = `一括推論中　残り ${j.left} / ${j.total} 枚`;
    $("jobBar").max = j.total; $("jobBar").value = j.total - j.left;
  } else if (wasRunning) {
    if (j.errors) fail(new Error(`一括推論が終わりました。${j.errors} 枚は失敗し、ラベルは変えていません`));
    else say("一括推論が終わりました", 4);
  }
  wasRunning = run;
  refresh();
  if (run || j.scan.running) jobTimer = setTimeout(poll, 300);
}

/* ---- 表示 ---- */
function buildList() {
  const ol = $("list"), top = ol.scrollTop; ol.textContent = ""; rows = []; curRow = null;
  files.forEach(([n, ok], i) => {
    const li = document.createElement("li"), b = document.createElement("button"),
          d = document.createElement("i"), s = document.createElement("span");
    s.textContent = n; b.title = n; b.append(d, s); li.append(b);
    if (ok) li.className = "ok";
    b.onclick = () => { b.blur(); jump(i); };
    ol.append(li); rows.push(li);
  });
  ol.scrollTop = top;
}
function setLabeled(name) {
  const i = files.findIndex(f => f[0] === name);
  if (i >= 0) { files[i][1] = true; rows[i].className = "ok"; }
}
function markRow() {
  if (curRow) curRow.removeAttribute("aria-current");
  curRow = rows[idx] && rows[idx].firstChild;
  if (curRow) { curRow.setAttribute("aria-current", "true"); rows[idx].scrollIntoView({block: "nearest"}); }
}
function buildClasses() {
  CLASSES.forEach((c, i) => {
    const b = document.createElement("button"); b.style.setProperty("--c", c.color);
    const n = document.createElement("span"), t = document.createElement("span"), k = document.createElement("kbd");
    n.className = "nm"; n.textContent = c.name; t.className = "ct"; k.textContent = i + 1;
    b.append(n, t, k); b.onclick = () => { setCls(i); };
    $("cls").append(b);
  });
}
function setCls(i) { cls = i; refresh(); }
function refresh() {
  $("empty").hidden = files.length > 0;
  $("name").textContent = cur ? cur.name + (cur.edited ? "（未保存）" : "") : "YOLO 枠の確認と修正";
  $("pos").textContent = files.length ? `${idx + 1} / ${files.length}` : "";
  $("dim").textContent = cur && cur.ready ? `${cur.w}×${cur.h}　${Math.round(scale() * 100)}%` : "";
  $("listHead").textContent = `ラベルあり ${files.filter(f => f[1]).length} / ${files.length} 枚`;
  $("headTxt").textContent = "頭を自動追加: " + (headAuto ? "ON" : "OFF");
  $("bHead").setAttribute("aria-pressed", headAuto);
  document.documentElement.style.setProperty("--cls", CLASSES[cls].color);
  [...$("cls").children].forEach((b, i) => {
    b.setAttribute("aria-pressed", i === cls);
    b.children[1].textContent = cur ? cur.boxes.filter(x => x[0] === i).length : 0;
  });
  const ed = !!can();
  for (const id of ["bSave", "bHl"]) $(id).disabled = !ed;
  $("bInfer").disabled = !ed || !Model.name;
  $("bUndo").disabled = !ed || !cur.undo.length;
  $("bClear").disabled = !ed || !cur.boxes.length;
  $("bPrev").disabled = $("bNext").disabled = !files.length;
  $("bMissing").disabled = $("bAll").disabled = !files.length || !Model.name;
  $("bExport").disabled = $("bRemove").disabled = !files.length;
  $("bWipe").hidden = Core.store.folder; $("bWipe").disabled = !files.length;
  paint();
}
let queued = false;
function paint() { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; draw(); }); } }

const cw = () => cv.clientWidth, ch = () => cv.clientHeight;
const scale = () => cur && cur.w ? Math.min(cw() / cur.w, ch() / cur.h) * zoom : 1;
function fit() { zoom = 1; vx = cur.w / 2; vy = cur.h / 2; }
function clampView() {
  const s = scale(), hw = cw() / 2 / s, hh = ch() / 2 / s;
  vx = cur.w > hw * 2 ? clamp(vx, hw, cur.w - hw) : cur.w / 2;
  vy = cur.h > hh * 2 ? clamp(vy, hh, cur.h - hh) : cur.h / 2;
}
const toImg = m => ({x: (m.x - cw() / 2) / scale() + vx, y: (m.y - ch() / 2) / scale() + vy});
function draw() {
  const d = window.devicePixelRatio || 1, W = Math.round(cw() * d), H = Math.round(ch() * d);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  ctx.setTransform(d, 0, 0, d, 0, 0);
  ctx.clearRect(0, 0, cw(), ch());
  if (!cur || !cur.ready) return;
  const s = scale(), ox = cw() / 2 - vx * s, oy = ch() / 2 - vy * s;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(cur.img, ox, oy, cur.w * s, cur.h * s);
  const hov = mouse && !drag && !pan && cur.loaded ? hit(toImg(mouse)) : -1;
  ctx.font = '12px "Yu Gothic UI",Meiryo,"Hiragino Sans",system-ui,sans-serif';
  ctx.textBaseline = "top"; ctx.lineJoin = "round";
  cur.boxes.forEach((b, i) => {
    const c = CLASSES[b[0]], col = c ? c.color : "#fff";
    const x = ox + b[1] * s, y = oy + b[2] * s, w = (b[3] - b[1]) * s, h = (b[4] - b[2]) * s;
    ctx.strokeStyle = col; ctx.lineWidth = i === hov ? 3 : 2;
    if (i === hov) { ctx.globalAlpha = .18; ctx.fillStyle = col; ctx.fillRect(x, y, w, h); ctx.globalAlpha = 1; }
    ctx.strokeRect(x, y, w, h);
    const ty = y - 16 < 0 ? y + 3 : y - 16;
    ctx.strokeStyle = "#000c"; ctx.lineWidth = 3; ctx.fillStyle = col;
    const label = c ? c.name : String(b[0]);
    ctx.strokeText(label, x + 2, ty); ctx.fillText(label, x + 2, ty);
  });
  const col = CLASSES[cls].color;
  if (drag) {
    const p = drag.a, q = drag.b;
    ctx.strokeStyle = col; ctx.lineWidth = 2;
    ctx.strokeRect(ox + Math.min(p.x, q.x) * s, oy + Math.min(p.y, q.y) * s, Math.abs(p.x - q.x) * s, Math.abs(p.y - q.y) * s);
  } else if (mouse && !pan && cur.loaded) {
    ctx.strokeStyle = col; ctx.globalAlpha = .45; ctx.lineWidth = 1; ctx.beginPath();
    ctx.moveTo(mouse.x + .5, 0); ctx.lineTo(mouse.x + .5, ch());
    ctx.moveTo(0, mouse.y + .5); ctx.lineTo(cw(), mouse.y + .5); ctx.stroke(); ctx.globalAlpha = 1;
  }
}

/* ---- マウス ---- */
const at = e => { const r = cv.getBoundingClientRect(); return {x: e.clientX - r.left, y: e.clientY - r.top}; };
cv.addEventListener("contextmenu", e => e.preventDefault());
cv.addEventListener("mousedown", e => { if (e.button === 1) e.preventDefault(); });
cv.addEventListener("pointerdown", e => {
  if (!cur || !cur.ready || drag || pan) return;
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  mouse = at(e);
  if (e.button === 1 || (e.button === 0 && space)) {
    pan = {m: mouse, button: e.button}; cv.classList.add("pan"); cv.setPointerCapture(e.pointerId);
  } else if (e.button === 0 && cur.loaded) {
    const p = toImg(mouse); drag = {a: p, b: p}; cv.setPointerCapture(e.pointerId);
  } else if (e.button === 2 && cur.loaded) {
    const i = hit(toImg(mouse));
    if (i >= 0) change(cur.boxes.filter((_, k) => k !== i));
  }
  paint();
});
cv.addEventListener("pointermove", e => {
  mouse = at(e);
  if (drag) { const p = toImg(mouse); drag.b = {x: clamp(p.x, 0, cur.w), y: clamp(p.y, 0, cur.h)}; }
  else if (pan) {
    vx -= (mouse.x - pan.m.x) / scale(); vy -= (mouse.y - pan.m.y) / scale();
    pan.m = mouse; clampView();
  }
  paint();
});
cv.addEventListener("pointerup", e => {
  if (drag && e.button === 0) { const {a, b} = drag; drag = null; addBox(a.x, a.y, b.x, b.y); }
  else if (pan && e.button === pan.button) { pan = null; cv.classList.remove("pan"); }
  paint();
});
cv.addEventListener("pointercancel", () => { drag = pan = null; cv.classList.remove("pan"); paint(); });
cv.addEventListener("pointerleave", () => { mouse = null; paint(); });
cv.addEventListener("wheel", e => {
  e.preventDefault();
  if (!cur || !cur.ready) return;
  const m = at(e), p = toImg(m), step = clamp(-e.deltaY * (e.deltaMode ? 33 : 1) / 100, -2, 2);
  zoom = clamp(zoom * 1.15 ** step, 1, 8);
  vx = p.x - (m.x - cw() / 2) / scale(); vy = p.y - (m.y - ch() / 2) / scale();
  clampView(); refresh();
}, {passive: false});
new ResizeObserver(() => { if (tab !== "Label") return; if (cur && cur.ready) { clampView(); refresh(); } else paint(); }).observe($("stage"));

/* ---- タブ ---- */
const TABS = ["Video", "Label"];
async function showTab(t) {
  if (t === tab) return;
  if (tab === "Label" && !await save(false)) return;     // 枠を保存してから移る
  tab = t; playing = false; drag = null;
  try { sessionStorage.setItem("tab", t); } catch (e) {}
  for (const x of TABS) {
    $("v" + x).hidden = x !== t; $("tab" + x).setAttribute("aria-selected", x === t);
  }
  if (t === "Label") { markRow(); paint(); }
  if (t === "Video") vrefresh();
}
function showModel(text) {
  $("model").textContent = text || (Model.name ? `モデル: ${Model.name}（${Model.gpu ? "GPU" : "CPU"}）` : "モデル: なし");
  if (!Model.name) return;
  const miss = CLASSES.filter((c, i) => !Model.map.includes(i)).map(c => c.name);
  $("modelInfo").textContent = `${Model.name}　見つけるもの: ${Model.names.join(", ")}` + (miss.length ? `　（${miss.join(", ")} は手で描いてください）` : "");
  $("bModel0").hidden = Model.name === MODEL_NAME;
}
// 解析の進み具合が変わったとき（どのタブにいても呼ばれる）
async function jobsChanged(old, j) {
  const s = j.scan, os = old.scan || {};
  $("stLabel").textContent = j.left ? `推論 残り${j.left}` : "";
  $("stVideo").textContent = s.running ? `解析 ${s.no}/${s.count}` : "";
  $("scanJob").hidden = !s.running;
  $("bScanAll").disabled = $("bScanOne").disabled = s.running || !vids.files.length;
  if (s.running) {
    $("scanTxt").textContent = `${s.name}　保存 ${s.saved} 枚`;
    $("scanBar").max = s.total || 1; $("scanBar").value = s.pos;
  }
  if ((s.saved || 0) !== (os.saved || 0) && s.saved || (os.running && !s.running)) await newImages();
  if (os.running && !s.running) {
    if (s.error) fail(new Error((s.saved ? `${s.saved} 枚を保存しましたが、` : "") + "解析できない動画がありました。" + s.error));
    else say(`解析${s.cancelled ? "を中止しました" : "が終わりました"}。${s.saved} 枚を保存しました`
      + (s.saved ? "。「2　枠を直す」で確認できます" : "。しきい値を下げるか、範囲を確かめてください"), 12);
  }
}
async function newImages() {
  const had = files.length;
  try { await loadState(cur && cur.name); } catch (e) { return fail(e); }
  if (!had && files.length) open(0); else { markRow(); refresh(); }
}

/* ---- 1 動画 ---- */
const vcv = $("vcv"), vx2 = vcv.getContext("2d");
let vids = {files: [], cfg: {}}, vi = 0, playing = false, reg = null;
let fr = {n: 0, img: null, score: 0, thr: 1, fps: 30, total: 0}, vbusy = false, vwant = null, cfgTimer = 0;
function applyVideo(v) {
  const name = vids.files[vi] && vids.files[vi][0];
  vids = v;
  const k = v.files.findIndex(f => f[0] === name); vi = k >= 0 ? k : Math.min(vi, Math.max(0, v.files.length - 1));
  const ol = $("vList"); ol.textContent = "";
  v.files.forEach(([n], i) => {
    const li = document.createElement("li"), b = document.createElement("button"), s = document.createElement("span");
    s.textContent = n; b.title = n; b.append(s); li.append(b);
    if (i === vi) b.setAttribute("aria-current", "true");
    b.onclick = () => vopen(i); ol.append(li);
  });
  $("vHead").textContent = `動画 ${v.files.length} 本`;
  const sel = $("banner"); sel.textContent = "";
  for (const n of v.banners) sel.add(new Option(n, n, false, n === v.banner));
  sel.add(new Option("使わない（画面の変化量で判定）", "", false, !v.banner));
  for (const s of v.sliders) if (document.activeElement !== $("s_" + s[0])) {
    $("s_" + s[0]).value = v.cfg[s[0]]; showSlider(s);
  }
  vrefresh();
}
function buildSliders(v) {
  v.sliders.forEach(s => {
    const [k, label, lo, hi, step] = s, d = document.createElement("label"); d.className = "sl";
    const t = document.createElement("span"), o = document.createElement("output"), r = document.createElement("input");
    t.textContent = label; o.id = "o_" + k;
    Object.assign(r, {type: "range", id: "s_" + k, min: lo, max: hi, step});
    r.oninput = () => { vids.cfg[k] = +r.value; showSlider(s); sendCfg({[k]: +r.value}); };
    d.append(t, o, r); $("sliders").append(d);
  });
}
function showSlider([k, , , , , dig, unit]) { $("o_" + k).textContent = (+$("s_" + k).value).toFixed(dig) + unit; }
let pend = {};
function flushCfg() { clearTimeout(cfgTimer); const p = pend; pend = {}; applyVideo(Videos.setCfg(p)); }
function sendCfg(d, wait = 150) {
  Object.assign(pend, d); clearTimeout(cfgTimer); vrefresh();
  cfgTimer = setTimeout(() => { flushCfg(); if (!playing) vshow(fr.n); }, wait);
}
async function vopen(i) {
  if (!vids.files.length) return vrefresh();
  vi = (i + vids.files.length) % vids.files.length; playing = false;
  fr = {n: 0, img: null, score: 0, thr: 1, fps: 30, total: 0};
  [...$("vList").children].forEach((li, k) => k === vi
    ? li.firstChild.setAttribute("aria-current", "true") : li.firstChild.removeAttribute("aria-current"));
  await vshow(0);
}
// 1枚ずつ取りに行く。取得中に頼まれた分は最後の1つだけ残す
async function vshow(n, late = 0) {
  if (!vids.files.length) return;
  if (vbusy) { vwant = n; return; }
  vbusy = true;
  const f = Videos.files[vi];
  try {
    const r = await Videos.preview(f, n, late);
    if (f !== Videos.files[vi]) { /* 取得中に別の動画へ移った */ }
    else if (r) fr = r;
    else if (playing && n > 0) vwant = 0; else playing = false;      // 最後まで来たら先頭へ
  } catch (e) { playing = false; fail(e); }
  vbusy = false;
  vrefresh();
  if (vwant !== null) { const w = vwant; vwant = null; await vshow(w); }
}
async function play() {
  if (playing || !fr.img) { playing = false; return vrefresh(); }
  playing = true; vrefresh();
  let next = performance.now();
  while (playing) {
    const n0 = fr.n; 
    await vshow(fr.n + 1, Math.floor((performance.now() - next) * fr.fps / 1000));
    next = Math.max(next + Math.max(1, fr.n - n0) * 1000 / fr.fps, performance.now() - 250);
    await new Promise(r => setTimeout(r, Math.max(0, next - performance.now())));
  }
  vrefresh();
}
const mmss = s => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;
function vrefresh() {
  const f = vids.files[vi], has = !!f;
  $("vEmpty").hidden = has; vcv.hidden = !has;
  $("vName").textContent = has ? f[0] : "動画がありません";
  $("vMeta").textContent = fr.img ? `${fr.fps.toFixed(1)}fps　${fr.total} フレーム` : "";
  $("bPlay").textContent = playing ? "停止" : "再生";
  $("bPlay").disabled = $("seek").disabled = $("bMake").disabled = !fr.img;
  $("seek").max = Math.max(0, fr.total - 1); if (document.activeElement !== $("seek") || playing) $("seek").value = fr.n;
  $("vTime").textContent = fr.img ? `${mmss(fr.n / fr.fps)} / ${mmss(fr.total / fr.fps)}` : "";
  $("bScanAll").disabled = $("bScanOne").disabled = !has || !!(st.scan && st.scan.running);
  const hit = fr.img && fr.score >= fr.thr;
  $("meter").className = "meter" + (hit ? " hit" : "");
  $("meter").firstChild.style.width = Math.min(100, fr.score / Math.max(.01, fr.thr * 2) * 100) + "%";
  $("scoreTxt").textContent = fr.img ? `${fr.score.toFixed(3)}（しきい値 ${fr.thr.toFixed(vids.banner ? 2 : 3)}）${hit ? " 検知" : ""}` : "";
  if (tab === "Video") requestAnimationFrame(vdraw);
}
function vfit() {
  const W = vcv.clientWidth, H = vcv.clientHeight, s = Math.min(W / fr.img.width, H / fr.img.height);
  return {s, w: fr.img.width * s, h: fr.img.height * s, x: (W - fr.img.width * s) / 2, y: (H - fr.img.height * s) / 2};
}
function vdraw() {
  const d = window.devicePixelRatio || 1, W = vcv.clientWidth, H = vcv.clientHeight;
  if (!W || !H) return;
  if (vcv.width !== Math.round(W * d) || vcv.height !== Math.round(H * d)) { vcv.width = Math.round(W * d); vcv.height = Math.round(H * d); }
  vx2.setTransform(d, 0, 0, d, 0, 0); vx2.clearRect(0, 0, W, H);
  if (!fr.img) return;
  const f = vfit(), r = reg ? regBox() : vids.cfg.region;
  vx2.drawImage(fr.img, f.x, f.y, f.w, f.h);
  vx2.lineWidth = 2; vx2.strokeStyle = !reg && fr.score >= fr.thr ? "#5aff8c" : "#ffd23c";
  vx2.strokeRect(f.x + r[0] * f.w, f.y + r[1] * f.h, r[2] * f.w, r[3] * f.h);
}
const vnorm = e => { const b = vcv.getBoundingClientRect(), f = vfit();
  return [clamp((e.clientX - b.left - f.x) / f.w, 0, 1), clamp((e.clientY - b.top - f.y) / f.h, 0, 1)]; };
const regBox = () => [Math.min(reg.a[0], reg.b[0]), Math.min(reg.a[1], reg.b[1]),
  Math.abs(reg.a[0] - reg.b[0]), Math.abs(reg.a[1] - reg.b[1])];
vcv.addEventListener("contextmenu", e => e.preventDefault());
vcv.addEventListener("pointerdown", e => {
  if (!fr.img) return;
  if (e.button === 0) { const p = vnorm(e); reg = {a: p, b: p}; vcv.setPointerCapture(e.pointerId); }
  else if (e.button === 2) { vids.cfg.region = vids.defaults.region.slice(); sendCfg({region: vids.cfg.region}, 0); say("範囲を初期値に戻しました"); }
});
vcv.addEventListener("pointermove", e => { if (reg) { reg.b = vnorm(e); vdraw(); } });
vcv.addEventListener("pointerup", e => {
  if (!reg || e.button !== 0) return;
  const r = regBox(); reg = null;
  if (r[2] >= .02 && r[3] >= .02) { vids.cfg.region = r; sendCfg({region: r}, 0); say("バナーの範囲を変更しました"); }
  vdraw();
});
vcv.addEventListener("wheel", e => {
  e.preventDefault();
  // いま判定に使っているほうのしきい値を動かす
  const s = vids.sliders[vids.banner ? 0 : 1], r = $("s_" + s[0]);
  r.value = +r.value - Math.sign(e.deltaY) * s[4]; r.oninput();
}, {passive: false});
new ResizeObserver(() => { if (tab === "Video") vdraw(); }).observe($("vStage"));
function videoKey(e) {
  const el = document.activeElement, t = el && el.tagName;
  if (t === "SELECT" || (t === "INPUT" && e.key.startsWith("Arrow"))) return;
  const k = e.key.toLowerCase();
  if (e.code === "Space" && t !== "BUTTON") { if (!e.repeat) play(); }
  else if (k === "n" && !e.repeat) vopen(vi + 1);
  else if (k === "arrowleft" || k === "arrowright") { playing = false; vshow(Math.max(0, fr.n + (k === "arrowleft" ? -1 : 1))); }
  else if (k === "escape") { reg = null; vdraw(); }
  else return;
  e.preventDefault();
}
async function addVideos(list) {
  const good = [...list].filter(f => /\.(mp4|m4v|mov|mkv|webm|ts|avi|wmv)$/i.test(f.name) || f.type.startsWith("video/"));
  if (!good.length) return list.length ? fail(new Error("動画ファイルを選んでください")) : undefined;
  for (const f of good) Videos.addVideo(f);
  applyVideo(Videos.state());
  say(`${good.length} 本を追加しました`);
  await vopen(Videos.files.findIndex(f => f.name === good[good.length - 1].name));
}
async function addBanner(f) {
  if (!f) return;
  try { applyVideo(await Videos.addBanner(f.name, f)); say(`テンプレ画像を ${f.name} にしました`); vshow(fr.n); } catch (e) { fail(e); }
}
$("fVideo").onchange = e => { const l = [...e.target.files]; e.target.value = ""; addVideos(l); };
$("fBanner").onchange = e => { const f = e.target.files[0]; e.target.value = ""; addBanner(f); };
const dropAt = () => $(tab === "Video" ? "vStage" : "stage");
addEventListener("dragover", e => { e.preventDefault(); if (!$("dlg").open) dropAt().classList.add("drop"); });
addEventListener("dragleave", e => { if (!e.relatedTarget) dropAt().classList.remove("drop"); });
addEventListener("drop", e => {
  e.preventDefault(); dropAt().classList.remove("drop");
  const l = [...e.dataTransfer.files]; if (!l.length) return;
  if (tab === "Video") addVideos(l); else importNew(l);
});
$("fImg").onchange = e => { const l = [...e.target.files]; e.target.value = ""; importNew(l); };

/* ---- 保存先とモデル ---- */
function showStore() {
  $("bStore").textContent = "保存先: " + (Core.store.folder ? `フォルダ「${Core.store.name}」` : "ブラウザの中");
}
function storeDialog() {
  $("stText").textContent = (Core.store.folder
    ? `いまはフォルダ「${Core.store.name}」の images と labels に直接保存しています。`
    : "いまはこのブラウザの中に保存しています。閲覧データを消すと一緒に消えるので、終わったら ZIP で書き出してください。")
    + (window.showDirectoryPicker ? "\n\nPC のフォルダを選ぶと、その中の images（画像）と labels（ラベル）をそのまま読み書きします。前のツールで使っていたフォルダも選べます。"
      : "\n\nPC のフォルダに直接保存するには、Chrome か Edge で開いてください。");
  $("bToDir").hidden = !window.showDirectoryPicker; $("bToIdb").hidden = !Core.store.folder;
  $("stDlg").showModal();
}
async function switchStore(s) {
  Core.cancel = true;
  if (!await save(false)) return;
  clearTimeout(autoTimer); cur = null; token++; idx = 0;
  Core.setStore(s); await loadState(); showStore(); await open(0);
}
async function useDir(dir) {
  if (["images", "labels"].includes(dir.name.toLowerCase())) throw new Error(`「${dir.name}」ではなく、その1つ上のフォルダを選んでください`);
  const s = await DirStore.open(dir), from = Core.store, n = from && !from.folder ? files.length : 0;
  if (n && await ask("画像を移しますか？", `ブラウザの中にある ${n} 枚の画像とラベルを、フォルダ「${dir.name}」にもコピーします。`, "コピーする")) {
    if (!await save(false)) return;
    const to = {store: s};
    for (const [i, [name]] of files.entries()) {
      if (i % 10 === 0) say(`コピーしています ${i} / ${n}`, 600);
      const r = await Core.addImage.call(to, name, await from.image(name)), t = await from.label(stemOf(name));
      if (t !== null && await s.label(stemOf(r.name)) === null) await s.putLabel(stemOf(r.name), t);
    }
  }
  await switchStore(s);
  await DB.put("kv", "dir", dir).catch(() => {});       // 覚えられない環境では、次回また選んでもらう
  say(`フォルダ「${dir.name}」を開きました（${files.length} 枚）`, 4);
}
$("bToDir").onclick = async () => {
  try { const d = await showDirectoryPicker({mode: "readwrite", id: "yolo"}); $("stDlg").close(); await useDir(d); }
  catch (e) { $("stDlg").close(); if (e.name !== "AbortError") fail(e); }
};
$("bToIdb").onclick = async () => { $("stDlg").close(); try { await DB.del("kv", "dir"); await switchStore(new IdbStore()); say("保存先をブラウザの中にしました"); } catch (e) { fail(e); } };
$("fModel").onchange = async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  say("モデルを読み込んでいます…", 120);
  try {
    const bytes = new Uint8Array(await f.arrayBuffer());
    await Model.use(f.name, bytes); showModel(); refresh();
    await DB.put("kv", "model", {name: f.name, bytes});
    say(`モデルを ${f.name} に替えました。次に開いたときも使います`, 5);
  } catch (x) { fail(new Error("モデルを替えられませんでした。" + x.message)); }
};
async function builtinModel() {
  try { say("モデルを読み込んでいます…", 120); await Model.use(MODEL_NAME, Model.builtin); await DB.del("kv", "model"); showModel(); refresh(); say("最初のモデルに戻しました"); } catch (e) { fail(e); }
}
$("conf").oninput = e => { Model.conf = +e.target.value; $("confOut").textContent = Model.conf.toFixed(2); try { localStorage.setItem("conf", Model.conf); } catch (x) { /* 覚えられなくても使える */ } };
$("seek").oninput = e => { playing = false; vshow(+e.target.value); };
$("banner").onchange = e => { sendCfg({banner: e.target.value}, 0); e.target.blur(); };
async function makeBanner() {
  playing = false;
  try { applyVideo(await Videos.makeBanner(Videos.files[vi], fr.n)); await vshow(fr.n);
    say(`枠の中を切り抜いて ${vids.banner} にしました`, 4); } catch (e) { fail(e); }
}
function defaults() {
  const d = vids.defaults, p = {region: d.region};
  for (const s of vids.sliders) p[s[0]] = d[s[0]];
  Object.assign(vids.cfg, p); sendCfg(p, 0); say("設定を初期値に戻しました");
}
async function scan(list) {
  try {
    flushCfg();
    playing = false;
    await Videos.scan(list); say(`${list.length} 本の解析を始めました。ほかのタブで作業を続けられます`, 5); poll();
  } catch (e) { fail(e); }
}

/* ---- ボタンとキー ---- */
const toggleHead = () => { headAuto = !headAuto; refresh(); };
const actions = {bSave: () => save(true), bPrev: () => go(-1), bNext: () => go(1), bInfer: rerun,
  bHl: highlight, bUndo: undo, bClear: clearAll, bHead: toggleHead, bMissing: () => batch("missing"),
  bAll: () => batch("all"), bImport: () => $("fImg").click(), bImport2: () => $("fImg").click(), bRemove: removeImage, bWipe: wipe,
  bStore: storeDialog, bModel: () => $("fModel").click(), bModel0: builtinModel, bReload: reload,
  bExport: exportAll,
  bUp: () => $("fVideo").click(), bBanner: () => $("fBanner").click(), bPlay: play, bMake: makeBanner,
  bDefaults: defaults, bScanAll: () => scan(Videos.files.slice()), bScanOne: () => scan([Videos.files[vi]]),
  bScanStop: () => { Core.cancel = true; }, 
  tabVideo: () => showTab("Video"), tabLabel: () => showTab("Label"),
  bStop: () => { Core.queue = []; poll(); }};
for (const id in actions) $(id).onclick = actions[id];

const keys = {s: actions.bSave, enter: actions.bSave, arrowleft: () => go(-1), arrowright: () => go(1),
  d: () => go(1), i: rerun, g: highlight, u: undo, x: clearAll, h: toggleHead,
  a: actions.bMissing, r: actions.bAll, f5: reload, f6: () => $("fImg").click(), delete: removeImage,
  escape: () => { drag = null; paint(); },
  1: () => setCls(0), 2: () => setCls(1), 3: () => setCls(2), 4: () => setCls(3)};
const repeatable = new Set(["arrowleft", "arrowright", "d", "u"]);
addEventListener("keydown", e => {
  if ($("dlg").open || $("stDlg").open || e.ctrlKey || e.metaKey || e.altKey) return;
  if (tab !== "Label") { if (tab === "Video") videoKey(e); return; }
  const el = document.activeElement, onBtn = el && el.tagName === "BUTTON";
  if (el && el.tagName === "INPUT" && e.key.startsWith("Arrow")) return;
  if (e.code === "Space" && !onBtn) { space = true; e.preventDefault(); return; }
  if (e.key === "Enter" && onBtn) return;
  let k = e.key.toLowerCase();
  if (k === "process" || k === "unidentified") k = e.code.replace(/^(Key|Digit|Numpad)/, "").toLowerCase();
  const f = keys[k];
  if (!f) return;
  e.preventDefault();
  if (drag && k !== "escape") return;
  if (!e.repeat || repeatable.has(k)) f();
});
addEventListener("keyup", e => { if (e.code === "Space") space = false; });
addEventListener("blur", () => { space = false; });
// マウスで押したボタンにフォーカスを残さない（次の Enter が保存になるように）
addEventListener("pointerup", e => { const b = e.target.closest && e.target.closest("button"); if (b) setTimeout(() => b.blur()); });
addEventListener("beforeunload", e => { if ((cur && cur.edited) || Core.scanJob.running) e.preventDefault(); });

(async () => {
  try {
    try { await DB.open(); } catch (e) { throw new Error("ブラウザの中に保存できない設定になっています。シークレットウィンドウなら通常のウィンドウで開いてください"); }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    await Videos.init(); Core.store = new IdbStore();
    try { Model.conf = +localStorage.getItem("conf") || 0.25; } catch (e) { /* 既定値のまま */ }
    $("conf").value = Model.conf; $("confOut").textContent = Model.conf.toFixed(2);
    buildClasses(); buildSliders(Videos.state()); applyVideo(Videos.state());
    // 前回フォルダを使っていたら、もう一度開いてよいか確かめる（ブラウザの決まりで毎回許可が要る）
    const dir = await DB.get("kv", "dir").catch(() => null);
    if (dir) {
      const q = {mode: "readwrite"};
      try {
        if (await dir.queryPermission(q) === "granted" ||
            (await ask("前回のフォルダを開きますか？", `フォルダ「${dir.name}」の画像とラベルを続きから使います。`, "開く") && await dir.requestPermission(q) === "granted"))
          Core.store = await DirStore.open(dir);
      } catch (e) { fail(new Error(`フォルダ「${dir.name}」を開けませんでした。保存先を選びなおしてください`)); }
    }
    showStore();
    await loadState();
    let last = ""; try { last = sessionStorage.getItem("tab"); } catch (e) { /* 覚えていなければ下で決める */ }
    showTab(TABS.includes(last) ? last : files.length ? "Label" : "Video");
    let want = ""; try { want = decodeURIComponent(location.hash.slice(1)); } catch (e) { /* 先頭から */ }
    const first = Math.max(0, files.findIndex(f => f[0] === want));
    // 画面を先に使えるようにして、モデルは後から読む
    showModel("モデルを読み込んでいます…");
    const loading = Model.start();
    const shown = open(first);
    try { await loading; } catch (e) { showModel("モデル: 使えません"); return fail(new Error("モデルを読み込めませんでした（枠は手で描けます）。" + e.message)); }
    await shown; showModel(); refresh();
    if (cur && cur.loaded && cur.source === "none" && !cur.edited && !cur.boxes.length) open(idx);
  } catch (e) { fail(e); }
})();
