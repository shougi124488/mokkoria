"use strict";
/* 画面と操作 */
const $ = id => document.getElementById(id);
const cv = $("cv"), ctx = cv.getContext("2d");
let files = [], idx = 0, rows = [];
// いま開いている画像。ready=画像が見える / loaded=枠を編集してよい
let cur = null;
let zoom = 1, vx = 0, vy = 0, cls = 0, headAuto = true;
let drag = null, pan = null, mouse = null, space = false, token = 0;
let curRow = null, tab = "", view = "todo";
const picked = new Set(), pickedV = new Set(), folded = new Set();   // チェックを入れた画像 / 動画、たたんだ動画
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
          boxes: [], undo: [], edited: false, human: !!Core.touched[name], source: "none"};
}
async function open(i, note) {
  const tell = (...a) => { if (tab === "Label") say(...a); };      // 別のタブの案内に割り込まない
  if (!files.length) { cur = null; token++; refresh(); return; }
  idx = (i + files.length) % files.length;
  const name = files[idx][0], my = ++token, c = cur = reset(name);
  drag = null; pan = null;
  history.replaceState(null, "", "#" + enc(name)); keepSpot();
  refresh(); markRow();
  try {
    const it = await Core.item(name);
    if (my !== token) return;
    Object.assign(c, {img: it.bmp, w: it.w, h: it.h, ready: true});
    fit();
    if (it.saved) {
      c.boxes = it.boxes; c.source = "saved"; c.loaded = true;
      tell(note || `保存済みのラベルを読み込みました（${c.boxes.length} 個）`);
    } else if (Model.name) {
      tell("推論しています…", 60); refresh();
      await new Promise(r => setTimeout(r, 120));     // 早送り中は推論しない
      if (my !== token) return;
      let got = null, err = null;
      try { got = await Core.infer(name); } catch (e) { err = e; }
      if (my !== token) return;
      c.loaded = true;
      if (got) { c.boxes = got; c.source = "infer"; tell(`推論で枠を描きました（${got.length} 個・未保存）`); }
      else fail(new Error("推論に失敗しました。" + err.message));
    } else {
      c.loaded = true;
      tell("ラベルなし。手動で囲んでください");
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
    if (r.written) await Core.touch([c.name], c.human);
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
  files = await Core.list(view);
  const have = new Set(files.map(f => f[0])); for (const n of [...picked]) if (!have.has(n)) picked.delete(n);
  buildList();
  if (keep) { const i = files.findIndex(f => f[0] === keep); if (i >= 0) idx = i; }
  if (idx >= files.length) idx = 0;
  return before;
}

/* ---- 編集（枠の配列は毎回作り直す） ---- */
const can = () => cur && cur.loaded;
/* auto=true は推論の結果を入れたとき。それ以外は「人が直した」とみなす */
function change(boxes, auto) {
  cur.undo.push([cur.boxes, cur.human]); cur.human = !auto;
  if (cur.undo.length > 80) cur.undo.shift();
  cur.boxes = boxes; cur.edited = true; refresh(); autosave();
}
// タブを急に閉じても残るように、直した枠は少し待って自動で保存する
let autoTimer = 0;
function autosave() { clearTimeout(autoTimer); autoTimer = setTimeout(() => { if (cur && cur.edited && !drag) save(false); }, 600); }
function addBox(x1, y1, x2, y2) {
  const b = clampBox(x1, y1, x2, y2, cur.w, cur.h), w = b[2] - b[0], h = b[3] - b[1];
  if (w < 1 || h < 1 || Math.max(w, h) * scale() < 3) return;      // 小さな頭も囲めるように1ピクセルから。ただのクリックは無視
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
  [cur.boxes, cur.human] = cur.undo.pop(); cur.edited = true; refresh(); autosave(); say("元に戻しました", 1.5);
}
function clearAll() {
  if (!can() || !cur.boxes.length) return;
  change([]); say("枠をすべて消しました（「戻す」で元に戻ります）");
}
function clearClass(i) {
  if (!can() || !cur.boxes.some(b => b[0] === i)) return;
  change(cur.boxes.filter(b => b[0] !== i)); say(`${CLASSES[i].name} の枠を消しました（「戻す」で元に戻ります）`);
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
    change(got, true); say(`推論しなおしました（${got.length} 個）`);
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
  if (view !== "todo") return say("「未確認」に切り替えてから使ってください（確認済みの枠を守るため）", 4);
  try {
    if (!await save(false)) return;
    if (mode === "all") {
      const n = files.filter(f => f[1]).length;
      if (!files.length) return say("画像がありません");
      if (n && !await ask("未確認の画像を0から推論しますか？",
        `未確認の ${n} 枚に付いている枠を、手で直したものも含めて推論結果で上書きします。元には戻せません。確認済みの画像は変えません。`,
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
    const added = [], same = [], had = files.length;
    for (const [i, f] of good.entries()) {
      if (i % 10 === 0) say(`画像を追加しています ${i} / ${good.length}`, 600);
      const r = await Core.addImage(f.name, f);
      if (r.added) added.push(r.name); else same.push(r.name);
    }
    const again = await Core.unhide(added.concat(same), "out");      // 一覧から外してあった画像は戻す
    await loadState(cur && cur.name);
    if (Model.name) { const no = new Set(files.filter(f => !f[1]).map(f => f[0])); Core.enqueue(added.filter(n => no.has(n)), false); }
    if (!had) await open(0); else { markRow(); refresh(); }
    const skip = list.length - added.length - again;
    say(`${added.length + again} 枚を追加しました` + (skip ? `（${skip} 件は同じ画像か、使えない形式でした）` : ""), 5);
    poll();
  } catch (e) { fail(e); }
}
/* 保存ボタン: ラベルを保存先に書き、「確認済み」へ移して次の画像へ */
let onlyFix = true, trail = [];                     // trail: 直前に片づけた画像。「前へ」で1つずつ取り消して戻る
try { onlyFix = localStorage.getItem("onlyFix") !== "0"; } catch (e) { /* 初期値 */ }
const flow = () => onlyFix && view === "todo";
async function saveDone() {
  if (navBusy || !can()) return;
  navBusy = true;
  try {
    const n = cur.name, k = cur.boxes.length;
    if (flow() && !cur.human) {                      // 直していない画像は保存せず、スキップに入れる
      clearTimeout(autoTimer); token++; cur = null; trail.push(n);
      await Core.hide([n], "skip"); await loadState(); await open(idx);
      return say("直していないのでスキップしました。" + (files.length ? `残り ${files.length} 枚（「前へ」で戻せます）` : "未確認の画像はもうありません"), 4);
    }
    if (!await save(true)) return;
    if (view === "todo") trail.push(n);
    if (view !== "todo") { await open(idx + 1); return say(`${n} を保存しました（枠 ${k} 個）`); }
    clearTimeout(autoTimer); token++; cur = null;
    await Core.hide([n], "done"); await loadState(); await open(idx);
    if (cur || !files.length) say(`${n} を保存しました（枠 ${k} 個）。` + (files.length ? `残り ${files.length} 枚` : "未確認の画像はもうありません"), 4);
  } catch (e) { fail(e); } finally { navBusy = false; }
}
/* 「未確認」と「確認済み」それぞれで、最後に開いていた画像を覚えておく。切り替えや開き直しのあと、そこへ戻る */
let spot = {};
try { spot = JSON.parse(localStorage.getItem("spot") || "{}") || {}; } catch (e) { /* 先頭から */ }
function keepSpot() { if (cur) { spot[view] = {name: cur.name, i: idx}; try { localStorage.setItem("spot", JSON.stringify(spot)); } catch (e) { /* 覚えられなくても使える */ } } }
function backTo() {
  const s = spot[view]; if (!s) return 0;
  const i = files.findIndex(f => f[0] === s.name);
  return i >= 0 ? i : clamp(s.i || 0, 0, Math.max(0, files.length - 1));      // その画像がもう無ければ、同じあたりの順番へ
}
async function next(e) {
  if (!flow()) return go(1);
  if (!e || !e.repeat) await saveDone();             // 押しっぱなしで、見ていない画像まで片づけない
}
async function prev(e) {
  if (!flow() || !trail.length) return go(-1);
  if (navBusy || (e && e.repeat)) return;
  navBusy = true;
  try {
    if (!await save(false)) return;
    const n = trail.pop(); clearTimeout(autoTimer); token++; cur = null;
    await Core.unhide([n]); await loadState(n); await open(Math.max(0, files.findIndex(f => f[0] === n))); say(`${n} を未確認に戻しました`);
  } catch (x) { fail(x); } finally { navBusy = false; }
}
$("onlyFix").onchange = e => { onlyFix = e.target.checked; trail = []; try { localStorage.setItem("onlyFix", onlyFix ? "1" : "0"); } catch (x) { /* 覚えられなくても使える */ } e.target.blur(); refresh(); };
async function setView(v) {
  if (v === view || !await save(false)) return;
  trail = [];
  clearTimeout(autoTimer); token++; cur = null; view = v; picked.clear();
  try { await loadState(); await open(backTo()); } catch (e) { fail(e); }
}
const targets = () => picked.size ? files.map(f => f[0]).filter(n => picked.has(n)) : cur ? [cur.name] : [];
/* 未確認 ⇔ 確認済み。チェックがあればその分、無ければいま開いている1枚 */
async function moveImages() {
  const list = targets(); if (!list.length || !await save(false)) return;
  trail = [];
  clearTimeout(autoTimer); token++; cur = null;
  try {
    if (view === "todo") await Core.hide(list, "done"); else await Core.unhide(list);
    picked.clear(); await loadState(); await open(idx);
    say(`${list.length} 枚を${view === "todo" ? "確認済みにしました" : "未確認に戻しました"}`);
  } catch (e) { fail(e); }
}
/* 削除ボタン: フォルダ保存なら一覧から外すだけ。ブラウザの中なら容量を空けるため本当に消す */
async function removeImages(list) {
  if (!list.length) return;
  const many = list.length > 1;
  if (many && Core.scanJob.running) return say("動画の解析が終わるか、中止してから押してください", 4);
  const dir = Core.store.folder, what = many ? `${list.length} 枚` : list[0];
  if (!dir && !await ask(many ? `${list.length} 枚を削除しますか？` : "この画像を削除しますか？",
    `${what} とラベルをブラウザの中から消します。元には戻せません。` + (many ? "必要なら先に書き出してください。" : ""), "削除する", many)) return;
  if (dir && !await save(false)) return;
  const keep = cur && !list.includes(cur.name) ? cur.name : null; trail = [];
  clearTimeout(autoTimer); token++; cur = null;
  let err = null;
  try {
    if (dir) await Core.hide(list, "out");
    else for (const [i, n] of list.entries()) { if (many && i % 20 === 0) say(`削除しています ${i} / ${list.length}`, 600); await Core.remove(n); }
    picked.clear();
  } catch (e) { err = e; }
  try { await loadState(keep); await open(idx); } catch (e) { err = err || e; }
  if (err) fail(new Error("一部を削除できませんでした。" + err.message));
  else say(what + (dir ? ` を一覧から外しました（フォルダ「${Core.store.name}」には残っています）` : " を削除しました"), 5);
}
const removeImage = () => cur && removeImages([cur.name]);
const removePicked = () => removeImages(targets());
const wipe = () => removeImages(files.map(f => f[0]));
async function bringBack() {
  try {
    if (!await save(false)) return;
    const out = Object.keys(Core.hidden).filter(n => Core.hidden[n] === "out"), n = Core.hiddenCount.out, had = files.length;
    await Core.unhide(out); await loadState(cur && cur.name);
    if (!had) await open(0); else { markRow(); refresh(); }
    say(`${n} 枚を未確認に戻しました`);
  } catch (e) { fail(e); }
}
async function reload() {
  try {
    if (!await save(false)) return;
    const before = await loadState(cur && cur.name), n = files.length;
    await open(idx, before === n ? `読み直しました（${n} 枚のまま）` : `読み直しました: ${before} → ${n} 枚`);
  } catch (e) { fail(e); }
}
/* ---- 書き出し ---- */
const exOpt = () => ({human: $("exFix").checked, boxed: $("exBox").checked, done: $("exDone").checked});
async function exportDialog() {
  try { if (!await save(false)) return; $("exDlg").showModal(); await exportCount(); } catch (e) { fail(e); }
}
let exToken = 0;
async function exportCount() {
  const my = ++exToken; $("exTxt").textContent = "数えています…"; $("bExZip").disabled = $("bExDir").disabled = true;
  const n = (await Core.exportable(exOpt())).length; if (my !== exToken) return;
  $("exTxt").textContent = `${n} 枚が対象です。削除ボタンで外した画像は含みません。\n\nフォルダに入れる: 選んだフォルダの images と labels にコピーします。\n学習用 ZIP: train / val（${Math.round(VAL_RATIO * 100)}%）に分け、data.yaml を付けます。`;
  $("bExZip").disabled = !n; $("bExDir").disabled = !n || !window.showDirectoryPicker;
}
$("exFix").onchange = $("exBox").onchange = $("exDone").onchange = () => exportCount().catch(fail);
$("bExZip").onclick = async () => {
  $("exDlg").close();
  try {
    const r = await Core.exportZip(await Core.exportable(exOpt()), (i, m) => { if (i % 10 === 0) say(`書き出しています ${i} / ${m}`, 600); });
    const a = document.createElement("a"); a.href = URL.createObjectURL(r.blob); a.download = "dataset.zip"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    say(`dataset.zip に書き出しました（train ${r.train} 枚 / val ${r.val} 枚）`, 10);
  } catch (e) { fail(e); }
};
$("bExDir").onclick = async () => {
  try {
    const d = await showDirectoryPicker({mode: "readwrite", id: "yolo-out"}); $("exDlg").close();
    const list = await Core.exportable(exOpt());
    await Core.exportDir(d, list, (i, m) => { if (i % 10 === 0) say(`コピーしています ${i} / ${m}`, 600); });
    say(`フォルダ「${d.name}」に ${list.length} 枚を入れました`, 8);
  } catch (e) { $("exDlg").close(); if (e.name !== "AbortError") fail(e); }
};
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
      if (c === cur && !c.edited) { c.boxes = it.boxes; c.undo = []; c.human = !!Core.touched[c.name]; c.source = "saved"; }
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
  if (run || j.scan.running || Learn.job.running) jobTimer = setTimeout(poll, 300);
}

/* ---- 表示 ---- */
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
/* チェックボックス。Shift を押しながらだと、前に押したところからまとめて付く */
let lastCheck = null;
function checkbox(set, key, order, label) {
  const c = el("input"); c.type = "checkbox"; c.checked = set.has(key); c.setAttribute("aria-label", label); c._key = key;
  c.onclick = e => {
    const list = order(), a = lastCheck && lastCheck[0] === set ? list.indexOf(lastCheck[1]) : -1, b = list.indexOf(key);
    for (const k of e.shiftKey && a >= 0 ? list.slice(Math.min(a, b), Math.max(a, b) + 1) : [key]) c.checked ? set.add(k) : set.delete(k);
    lastCheck = [set, key]; syncChecks(); c.blur();
  };
  return c;
}
function syncChecks() {
  for (const c of document.querySelectorAll(".list li input")) {
    if (c._group) { const n = c._group.filter(k => picked.has(k)).length; c.checked = n === c._group.length; c.indeterminate = n > 0 && !c.checked; }
    else c.checked = (c.closest("#list") ? picked : pickedV).has(c._key);
  }
  refresh(); vrefresh();
}
/* 全部選ぶ / 全部はずす */
function allBox(id, set, keys, text) {
  const c = $(id), n = keys.filter(k => set.has(k)).length;
  c.checked = keys.length > 0 && n === keys.length; c.indeterminate = n > 0 && !c.checked; c.disabled = !keys.length; $(id + "T").textContent = n ? `${n} ${text}を選択中` : "全部選ぶ";
}
$("allImg").onclick = e => { for (const f of files) e.target.checked ? picked.add(f[0]) : picked.delete(f[0]); syncChecks(); e.target.blur(); };
$("allVid").onclick = e => { for (const f of Videos.files) e.target.checked ? pickedV.add(f) : pickedV.delete(f); syncChecks(); e.target.blur(); };
const secs = ms => `${Math.floor(ms / 60000)}:${(ms % 60000 / 1000).toFixed(2).padStart(5, "0")}`;
function buildList() {
  const ol = $("list"), top = ol.scrollTop, all = () => files.map(f => f[0]); ol.textContent = ""; rows = []; curRow = null;
  let group = null;
  files.forEach(([n, ok, shot], i) => {
    const g = shot ? shot.video : "動画以外の画像";
    if (g !== group) {
      group = g;
      const names = files.filter(f => (f[2] ? f[2].video : "動画以外の画像") === g).map(f => f[0]), h = el("li", "grp"), c = el("input"), b = el("button", "", undefined);
      c.type = "checkbox"; c._group = names; c.setAttribute("aria-label", g + " を全部選ぶ");
      c.onclick = () => { for (const x of names) c.checked ? picked.add(x) : picked.delete(x); syncChecks(); c.blur(); };
      b.append(el("span", "", g), el("small", "", names.length)); b.setAttribute("aria-expanded", !folded.has(g)); b.title = g + "（クリックでたたむ / 開く）";
      b.onclick = () => { folded.has(g) ? folded.delete(g) : folded.add(g); buildList(); markRow(true); };
      h.append(c, b); ol.append(h);
      const k = names.filter(x => picked.has(x)).length; c.checked = k === names.length; c.indeterminate = k > 0 && !c.checked;
    }
    const li = el("li", (ok ? "ok" : "") + (Core.touched[n] ? " fix" : "")), b = el("button");
    b.append(el("i"), el("span", "", shot ? secs(shot.ms) : n)); b.title = n; b.onclick = () => { b.blur(); jump(i); };
    li.append(checkbox(picked, n, all, n + " を選ぶ"), b); li.hidden = folded.has(g); li._b = b; li._g = g;
    ol.append(li); rows.push(li);
  });
  ol.scrollTop = top;
}
function setLabeled(name) {
  const i = files.findIndex(f => f[0] === name);
  if (i >= 0) { files[i][1] = true; rows[i].classList.add("ok"); }
}
function markRow(stay) {
  if (curRow) curRow.removeAttribute("aria-current");
  const r = rows[idx]; curRow = r && r._b; if (!curRow) return;
  if (r.hidden && !stay) { folded.delete(r._g); buildList(); return markRow(true); }
  curRow.setAttribute("aria-current", "true"); if (!r.hidden) rows[idx].scrollIntoView({block: "nearest"});
}
function buildClasses() {
  CLASSES.forEach((c, i) => {
    const r = el("div", "row"), b = el("button"), k = el("kbd"), x = el("button", "clr", "消す"); r.style.setProperty("--c", c.color);
    k.dataset.k = "Label.c" + i; b.append(el("span", "nm", c.name), el("span", "ct"), k); b.onclick = () => setCls(i);
    x.title = `この画像の ${c.name} の枠を全部消す`; x.onclick = () => clearClass(i);
    r.append(b, x); $("cls").append(r);
  });
}
function setCls(i) { cls = i; refresh(); }
function refresh() {
  $("empty").hidden = files.length > 0;
  $("name").textContent = cur ? cur.name + (cur.edited ? "（未保存）" : "") : "YOLO 枠の確認と修正";
  $("pos").textContent = files.length ? `${idx + 1} / ${files.length}` : "";
  $("dim").textContent = cur && cur.ready ? `${cur.w}×${cur.h}　${Math.round(scale() * 100)}%` : "";
  $("listHead").textContent = `${files.length} 枚（直した ${files.filter(f => Core.touched[f[0]]).length} 枚）`;
  const nx = picked.size, H = Core.hiddenCount;
  $("bTodo").textContent = `未確認 ${H.todo || 0}`; $("bDone").textContent = `確認済み ${H.done}`;
  $("bSkip").textContent = `スキップ ${H.skip}`; $("bTodo").setAttribute("aria-pressed", view === "todo"); $("bDone").setAttribute("aria-pressed", view === "done"); $("bSkip").setAttribute("aria-pressed", view === "skip");
  $("onlyFix").checked = onlyFix; $("saveT").textContent = view !== "todo" ? "保存して次へ" : flow() && cur && !cur.human ? "スキップして次へ" : "保存して次へ"; $("bSave").classList.toggle("skip", !!(flow() && cur && !cur.human));
  if (cur && rows[idx] && rows[idx].classList) rows[idx].classList.toggle("fix", cur.human);
  allBox("allImg", picked, files.map(f => f[0]), "枚");
  $("bPickDel").textContent = `選んだ ${nx} 枚を削除`; $("bPickDel").hidden = !nx;
  $("bMove").textContent = (nx ? `選んだ ${nx} 枚を` : "この画像を") + (view === "todo" ? "確認済みにする" : "未確認に戻す"); $("bMove").disabled = !files.length;
  $("bBack").hidden = !H.out; $("bBack").textContent = `削除した ${H.out} 枚を戻す`;
  $("emptyT").textContent = view === "done" ? "確認済みの画像はまだありません" : view === "skip" ? "スキップした画像はありません" : H.done || H.skip ? `未確認の画像はありません（確認済み ${H.done} 枚・スキップ ${H.skip} 枚）` : "画像がまだありません";
  $("headTxt").textContent = "頭を自動追加: " + (headAuto ? "ON" : "OFF");
  $("bHead").setAttribute("aria-pressed", headAuto);
  document.documentElement.style.setProperty("--cls", CLASSES[cls].color);
  [...$("cls").children].forEach((r, i) => {
    const b = r.firstChild, n = cur ? cur.boxes.filter(x => x[0] === i).length : 0;
    b.setAttribute("aria-pressed", i === cls); b.children[1].textContent = n; r.lastChild.disabled = !n;
  });
  const ed = !!can();
  for (const id of ["bSave", "bHl"]) $(id).disabled = !ed;
  $("bInfer").disabled = !ed || !Model.name || ftRun; $("bUpdate").disabled = !Model.name || ftRun; $("bModel").disabled = $("bModel0").disabled = $("bUnpatch").disabled = $("bOnnx").disabled = !Model.name || ftRun;
  $("bUndo").disabled = !ed || !cur.undo.length;
  $("bClear").disabled = !ed || !cur.boxes.length;
  $("bPrev").disabled = $("bNext").disabled = !files.length;
  $("bMissing").disabled = $("bAll").disabled = !files.length || !Model.name;
  $("bRemove").disabled = !files.length; $("bExport").disabled = !(H.todo || H.done || H.skip);
  $("bWipe").disabled = !files.length;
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
  bars();
  if (!cur || !cur.ready) return;
  const s = scale(), ox = cw() / 2 - vx * s, oy = ch() / 2 - vy * s;
  ctx.imageSmoothingQuality = "high"; ctx.imageSmoothingEnabled = s < 8;      // 大きく拡大したときは画素の境目が見えるように
  ctx.drawImage(cur.img, ox, oy, cur.w * s, cur.h * s);
  const hov = mouse && !drag && !pan && cur.loaded ? hit(toImg(mouse)) : -1;
  ctx.font = '12px "Yu Gothic UI",Meiryo,"Hiragino Sans",system-ui,sans-serif';
  ctx.textBaseline = "top"; ctx.lineJoin = "round";
  cur.boxes.forEach((b, i) => {
    const c = CLASSES[b[0]], col = c ? c.color : "#fff";
    const x = ox + b[1] * s, y = oy + b[2] * s, w = (b[3] - b[1]) * s, h = (b[4] - b[2]) * s;
    ctx.strokeStyle = col; ctx.lineWidth = Math.min(w, h) < 40 ? 1 : i === hov ? 3 : 2;      // 小さい枠は細い線で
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
    ctx.strokeStyle = col; ctx.lineWidth = 1;
    ctx.strokeRect(ox + Math.min(p.x, q.x) * s, oy + Math.min(p.y, q.y) * s, Math.abs(p.x - q.x) * s, Math.abs(p.y - q.y) * s);
  } else if (mouse && !pan && cur.loaded) {
    ctx.strokeStyle = col; ctx.globalAlpha = .45; ctx.lineWidth = 1; ctx.beginPath();
    ctx.moveTo(mouse.x + .5, 0); ctx.lineTo(mouse.x + .5, ch());
    ctx.moveTo(0, mouse.y + .5); ctx.lineTo(cw(), mouse.y + .5); ctx.stroke(); ctx.globalAlpha = 1;
  }
}

/* ---- スクロールバー（画像の拡大中と、シークバーの拡大中） ---- */
class Bar {
  constructor(id, onMove) {
    this.e = $(id); this.b = this.e.firstElementChild; this.v = this.e.classList.contains("v"); this.p = 0; this.s = 1;
    const pos = e => { const r = this.e.getBoundingClientRect(); return this.v ? (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width; };
    let grab = null;
    this.e.addEventListener("pointerdown", e => {
      e.stopPropagation(); e.preventDefault(); const q = pos(e);
      grab = q >= this.p && q <= this.p + this.s ? q - this.p : this.s / 2;      // つまみの外を押したらそこへ飛ぶ
      this.e.setPointerCapture(e.pointerId); onMove(clamp(q - grab, 0, 1 - this.s));
    });
    this.e.addEventListener("pointermove", e => { if (grab !== null) onMove(clamp(pos(e) - grab, 0, 1 - this.s)); });
    for (const k of ["pointerup", "pointercancel"]) this.e.addEventListener(k, () => { grab = null; });
  }
  /* p=先頭の位置, s=見えている長さ（どちらも全体を1とした割合） */
  set(p, s) {
    this.p = p; this.s = s; this.e.hidden = s >= 0.999;
    const a = p * 100 + "%", b = Math.max(s * 100, 2) + "%";
    if (this.v) { this.b.style.top = a; this.b.style.height = b; } else { this.b.style.left = a; this.b.style.width = b; }
  }
}
const barH = new Bar("sbH", p => { vx = (p + barH.s / 2) * cur.w; clampView(); paint(); });
const barV = new Bar("sbV", p => { vy = (p + barV.s / 2) * cur.h; clampView(); paint(); });
function bars() {
  if (!cur || !cur.ready) { barH.set(0, 1); barV.set(0, 1); return; }
  const s = scale(), a = Math.min(1, cw() / s / cur.w), b = Math.min(1, ch() / s / cur.h);
  barH.set(clamp(vx / cur.w - a / 2, 0, 1 - a), a); barV.set(clamp(vy / cur.h - b / 2, 0, 1 - b), b);
}

/* ---- 左の一覧の幅 ---- */
function setWidth(w) { document.body.style.setProperty("--lw", w ? clamp(w, 170, Math.max(170, innerWidth - 640)) + "px" : ""); try { localStorage.setItem("lw", w || ""); } catch (e) { /* 覚えられなくても使える */ } }
for (const g of document.querySelectorAll(".grip")) {
  g.addEventListener("pointerdown", e => { e.preventDefault(); g.setPointerCapture(e.pointerId); g.classList.add("on"); });
  g.addEventListener("pointermove", e => { if (g.classList.contains("on")) setWidth(e.clientX); });
  for (const k of ["pointerup", "pointercancel"]) g.addEventListener(k, () => g.classList.remove("on"));
  g.addEventListener("dblclick", () => setWidth(0));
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
  zoom = clamp(zoom * 1.15 ** step, 1, 40);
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
  const know = Model.names.filter(n => !Model.untrained.includes(n)), miss = CLASSES.map(c => c.name).filter((n, i) => !Model.map.some((m, k) => m === i && know.includes(Model.names[k]))), I = Model.info;
  $("modelInfo").textContent = `${Model.name}　見つけるもの: ${know.join(", ")}` + (miss.length ? `　（${miss.join(", ")} は手で描いてください）` : "") + (Model.why ? `　GPU を使えない理由: ${Model.why}` : "");
  if (I) $("modelInfo").textContent += `\n更新済み（${I.n} 枚で学習）。${ftText(I)}`;
  $("bModel0").hidden = Model.name === MODEL_NAME; $("bUnpatch").hidden = !I;
}
// 解析の進み具合が変わったとき（どのタブにいても呼ばれる）
async function jobsChanged(old, j) {
  const s = j.scan, os = old.scan || {};
  $("stLabel").textContent = j.left ? `推論 残り${j.left}` : "";
  $("stVideo").textContent = s.running ? `解析 ${s.no}/${s.count}${Core.paused ? " 一時停止中" : ""}` : "";
  $("scanJob").hidden = !s.running;
  $("bScanAll").disabled = $("bScanOne").disabled = $("bVidDel").disabled = $("bVidClear").disabled = s.running || !vids.files.length;
  const ln = Learn.job; $("lnJob").hidden = !ln.running; $("bPause").textContent = $("bLnPause").textContent = Core.paused ? "再開" : "一時停止";
  if (ln.running) { $("lnJobTxt").textContent = `${ln.note}　${ln.name}`; $("lnBar").max = ln.total || 1; $("lnBar").value = ln.pos; }
  if (s.running) {
    $("scanTxt").textContent = `${s.name}　保存 ${s.saved} 枚` + (s.speed > 1 ? `　${Math.round(s.speed)}倍速` : "");
    $("scanBar").max = s.total || 1; $("scanBar").value = s.pos;
  }
  if ((s.saved || 0) !== (os.saved || 0) && s.saved || (os.running && !s.running)) await newImages();
  if (os.running && !s.running) {
    if (s.error) fail(new Error((s.saved ? `${s.saved} 枚を保存しましたが、` : "") + "解析できない動画がありました。" + s.error));
    else say(`解析${s.cancelled ? "を中止しました" : "が終わりました"}。${s.saved} 枚を保存しました`
      + (s.again ? `（ほかに ${s.again} 枚は前に保存した場面でした）` : "") + (s.saved ? "。「2　枠を直す」で確認できます" : s.again ? "" : "。しきい値を下げるか、範囲を確かめてください"), 12);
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
    const li = el("li"), b = el("button"), f = Videos.files[i]; b.append(el("span", "", n)); b.title = n;
    li.append(checkbox(pickedV, f, () => Videos.files, n + " を選ぶ"), b); li._b = b;
    if (i === vi) b.setAttribute("aria-current", "true");
    b.onclick = () => vopen(i); ol.append(li);
  });
  $("vHead").textContent = `動画 ${v.files.length} 本`;
  const sel = $("banner"); sel.textContent = "";
  if (Learn.model) sel.add(new Option(`学習した見分け方（${Learn.model.n}枚）`, "@learn", false, v.banner === "@learn"));
  for (const n of v.banners) sel.add(new Option("テンプレ画像: " + n, n, false, n === v.banner));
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
  vi = (i + vids.files.length) % vids.files.length; playing = false; tz = 1; tw = 0;
  fr = {n: 0, img: null, score: 0, thr: 1, fps: 30, total: 0};
  [...$("vList").children].forEach((li, k) => k === vi
    ? li._b.setAttribute("aria-current", "true") : li._b.removeAttribute("aria-current"));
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
  allBox("allVid", pickedV, Videos.files, "本"); const pv = pickedV.size; $("bVidPick").textContent = `選んだ ${pv} 本を削除`; $("bVidPick").hidden = !pv; $("bVidPick").disabled = Core.scanJob.running || Learn.job.running;
  $("bScanOne").firstChild.textContent = pv ? `選んだ ${pv} 本を解析` : "この動画だけ解析";
  $("bBack5").disabled = $("bFwd5").disabled = !fr.img; learnText(); timeline();
  $("bVidDel").disabled = $("bVidClear").disabled = !has || !!(st.scan && st.scan.running);
  $("bPlay").disabled = $("bShot").disabled = $("seek").disabled = $("bMake").disabled = !fr.img;
  if (document.activeElement !== $("seek") || playing) $("seek").value = fr.n;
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
  const f = vfit(), r = reg ? regBox() : vids.cfg.region; vx2.imageSmoothingQuality = "high";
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
async function addVideos(list) {
  const good = [...list].filter(f => /\.(mp4|m4v|mov|mkv|webm|ts|avi|wmv)$/i.test(f.name) || f.type.startsWith("video/"));
  if (!good.length) return list.length ? fail(new Error("動画ファイルを選んでください")) : undefined;
  for (const f of [...good].reverse()) Videos.addVideo(f);
  applyVideo(Videos.state());
  say(`${good.length} 本を追加しました`);
  await vopen(Videos.files.findIndex(f => f.name === good[0].name));
}
// 一覧から外すだけで、PC にある元の動画ファイルは消さない
async function removeVideos(list) {
  if (!list.length || !list[0]) return;
  if (Core.scanJob.running || Learn.job.running) return say("動画の処理が終わるか、中止してから外してください", 4);
  playing = false; vwant = null;
  try {
    await Videos.remove(list); for (const f of list) pickedV.delete(f);
    fr = {n: 0, img: null, score: 0, thr: 1, fps: 30, total: 0};
    applyVideo(Videos.state());
    await vopen(vi);
    say((list.length === 1 ? list[0].name : `${list.length} 本`) + " を一覧から外しました（元の動画は PC に残っています）", 5);
  } catch (e) { fail(e); }
}
async function addBanner(f) {
  if (!f) return;
  try { applyVideo(await Videos.addBanner(f.name, f)); say(`テンプレ画像を ${f.name} にしました`); vshow(fr.n); } catch (e) { fail(e); }
}
$("fVideo").onchange = e => { const l = [...e.target.files]; e.target.value = ""; addVideos(l); };
$("fBanner").onchange = e => { const f = e.target.files[0]; e.target.value = ""; addBanner(f); };
const dropAt = () => $(tab === "Video" ? "vStage" : "stage");
addEventListener("dragover", e => { e.preventDefault(); if (!document.querySelector("dialog[open]")) dropAt().classList.add("drop"); });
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
  Core.cancel = true; Scan.cancel(); view = "todo"; picked.clear();
  if (!await save(false)) return;
  clearTimeout(autoTimer); cur = null; token++; idx = 0; spot = {}; trail = [];
  await Core.setStore(s); await loadState(); showStore(); await open(0);
}
async function useDir(dir) {
  if (["images", "labels"].includes(dir.name.toLowerCase())) throw new Error(`「${dir.name}」ではなく、その1つ上のフォルダを選んでください`);
  const s = await DirStore.open(dir), from = Core.store, fixed = {...Core.touched}, all = from.folder ? [] : await Core.listAll(), n = all.length, marks = {}, moved = [];
  if (n && await ask("画像を移しますか？", `ブラウザの中にある ${n} 枚の画像とラベルを、フォルダ「${dir.name}」にもコピーします。`, "コピーする")) {
    if (!await save(false)) return;
    const to = {store: s};
    for (const [i, [name]] of all.entries()) {
      if (i % 10 === 0) say(`コピーしています ${i} / ${n}`, 600);
      const r = await Core.addImage.call(to, name, await from.image(name)), t = await from.label(stemOf(name));
      if (t !== null && await s.label(stemOf(r.name)) === null) await s.putLabel(stemOf(r.name), t);
      if (Core.hidden[name]) marks[r.name] = Core.hidden[name];
      moved.push([name, r.name]);
    }
  }
  await switchStore(s);
  if (moved.length) await Core.touch(moved.filter(m => fixed[m[0]]).map(m => m[1]), true);
  if (Object.keys(marks).length) { for (const n in marks) await Core.hide([n], marks[n]); await loadState(); await open(0); }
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
    await Model.use(f.name, bytes);
    await DB.put("kv", "model", {name: f.name, bytes}); await DB.del("kv", "patch"); showModel(); refresh();
    say(`モデルを ${f.name} に替えました。次に開いたときも使います`, 5);
  } catch (x) { fail(new Error("モデルを替えられませんでした。" + x.message)); }
};
/* ---- 確認済みの画像でモデルを更新 ---- */
let ftRun = false;
const ftText = I => `学習に使っていない ${I.hold} 枚で比べた結果: ` + I.names.map((n, c) => { const b = I.before[c], a = I.after[c]; return a[0] ? `${n} ${a[0]}個中 ${b[1]}→${a[1]}個を発見（まちがい ${b[2] - b[1]}→${a[2] - a[1]}個）` : ""; }).filter(Boolean).join("、");
async function updateModel() {
  if (ftRun) return;
  try {
    if (!await save(false)) return;
    if (!Model.canTrain) return fail(new Error("いまのモデルは更新に対応していません。「最初のモデルに戻す」を押してから使ってください"));
    const all = await Core.lessons(), boxed = all.filter(x => x.text.trim()).length;
    if (boxed < 10) return say(`枠のある「確認済み」の画像が10枚以上必要です（いま ${boxed} 枚）。100枚以上あると効果が出やすくなります`, 8);
    if (!await ask("モデルを更新しますか？", `確認済みの ${all.length} 枚を使って、いまのモデルを学習しなおします。5枚に1枚は学習に使わず、更新の前後を比べるのに使います。\n\n前より良くならなかったときは、モデルを変えません。更新したあとも、いつでも前に戻せます。`, "更新する")) return;
    ftRun = true; Model.stop = false; $("ftJob").hidden = false; refresh();
    const items = []; for (const x of all) { const f = await Core.frame(x.key); items.push({...x, boxes: parseLabel(x.text, f.w, f.h)}); }
    const t0 = performance.now();
    const r = await Model.update(items, (a, note) => { const el = (performance.now() - t0) / 1000, left = a > 0.05 ? el / a * (1 - a) : 0; $("ftBar").value = a; $("ftTxt").textContent = note + (left ? `　残り 約${left < 60 ? Math.ceil(left / 10) * 10 + "秒" : Math.ceil(left / 60) + "分"}` : ""); });
    showModel(); say((r.better ? "モデルを更新しました。" : "前より良くならなかったので、モデルは変えていません。確認済みの画像を増やしてから試してください。") + ftText(r), 30);
  } catch (e) { if (e.message === "中止しました") say("更新を中止しました。モデルは前のままです"); else fail(new Error("モデルを更新できませんでした。" + e.message)); }
  ftRun = false; $("ftJob").hidden = true; refresh();
}
async function unpatch() {
  if (!await ask("更新する前に戻しますか？", "確認済みの画像で更新した内容を消します。画像とラベルは残るので、もう一度更新できます。", "戻す")) return;
  try { say("モデルを読み込んでいます…", 60); await DB.del("kv", "patch"); const own = await DB.get("kv", "model"); await Model.use(Model.name, own ? own.bytes : Model.builtin); showModel(); refresh(); say("更新する前のモデルに戻しました"); } catch (e) { fail(e); }
}
async function onnxOut() {
  try { const b = await Model.call("bytes"), a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([b])); a.download = stemOf(Model.name) + (Model.info ? "_updated" : "") + ".onnx"; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); say(a.download + " に書き出しました。ほかのブラウザの「別のモデル（.onnx）に替える」で使えます", 8); } catch (e) { fail(e); }
}
$("fZip").onchange = async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  try {
    if (!await save(false)) return;
    say("ZIP を読み込んでいます…", 600); const had = files.length;
    const r = await Core.importDataset(f, (i, m) => { if (i % 10 === 0) say(`読み込んでいます ${i} / ${m}`, 600); });
    await loadState(cur && cur.name); if (!had) await open(0); else { markRow(); refresh(); }
    say(`${r.added} 枚を「確認済み」に足しました` + (r.same ? `（${r.same} 枚はもうあったので、いまの枠のまま）` : ""), 8);
  } catch (x) { fail(x); }
};
async function builtinModel() {
  try { say("モデルを読み込んでいます…", 120); await Model.use(MODEL_NAME, Model.builtin); await DB.del("kv", "model"); await DB.del("kv", "patch"); showModel(); refresh(); say("最初のモデルに戻しました"); } catch (e) { fail(e); }
}
$("conf").oninput = e => { Model.conf = +e.target.value; $("confOut").textContent = Model.conf.toFixed(2); try { localStorage.setItem("conf", Model.conf); } catch (x) { /* 覚えられなくても使える */ } };
/* シークバーの拡大。tz=倍率, tw=見えている範囲の先頭のコマ */
let tz = 1, tw = 0;
const tMax = () => Math.max(1, fr.total / Math.max(2, fr.fps * 2));      // 一番拡大すると2秒ぶん
const barT = new Bar("sbT", p => { tw = p * fr.total; hold = true; timeline(); });
let hold = false;                                  // バーで動かした直後は、再生位置へ引き戻さない
function timeline() {
  if (playing) hold = false;
  const len = fr.total / tz;
  if (!hold && (fr.n < tw || fr.n > tw + len - 1)) tw = fr.n - len * (playing ? 0.05 : 0.5);
  tw = clamp(tw, 0, Math.max(0, fr.total - len));
  const a = Math.ceil(tw), b = Math.max(a, Math.min(fr.total - 1, Math.floor(tw + len - 1)));
  $("seek").min = a; $("seek").max = b; if (document.activeElement !== $("seek") || playing) $("seek").value = fr.n;
  barT.set(fr.total ? tw / fr.total : 0, 1 / tz);
  $("tzTxt").textContent = `${tz < 10 ? tz.toFixed(1).replace(".0", "") : Math.round(tz)}倍`;
  $("tA").textContent = fr.img ? mmss(a / fr.fps) : ""; $("tB").textContent = fr.img ? mmss(b / fr.fps) : "";
  $("bTzOut").disabled = tz <= 1; $("bTzIn").disabled = !fr.img || tz >= tMax() - 1e-6;
}
function zoomTime(k, at = null) {
  if (!fr.img) return;
  const len = fr.total / tz, c = at === null ? fr.n : tw + at * len, q = at === null ? 0.5 : at;
  tz = clamp(tz * k, 1, tMax()); tw = c - q * fr.total / tz; hold = at !== null; timeline();
}
$("seek").addEventListener("wheel", e => {
  e.preventDefault(); const r = $("seek").getBoundingClientRect(); zoomTime(1.4 ** clamp(-e.deltaY / 100, -2, 2), clamp((e.clientX - r.left) / r.width, 0, 1));
}, {passive: false});
function skip(sec) {
  if (!fr.img) return;
  hold = false; const was = playing; playing = false;
  vshow(clamp(Math.round(fr.n + sec * fr.fps), 0, fr.total - 1)).then(() => { if (was) play(); });
}
function step(d) { hold = false; playing = false; vshow(clamp(fr.n + d, 0, Math.max(0, fr.total - 1))); }

/* ---- バナーの学習 ---- */
function learnText() {
  const p = Learn.count(1), n = Learn.count(0), u = Learn.count(null), m = Learn.model, busy = Learn.job.running || Core.scanJob.running;
  $("lnTxt").textContent = p + n + u === 0 ? "動画を入れて「候補を集める」を押すと、バナーが出ていそうな場面を自動で選びます。"
    : `あり ${p}・なし ${n}・まだ選んでいない ${u}` + (m ? `\n学習済み（${m.n}枚）: 「あり」${m.tp}枚中${m.hit}枚を検知、「なし」${m.tn}枚中${m.rej}枚を正しく除外` + (m.stamp !== Learn.stamp() ? "\n選びなおした分はまだ学習していません" : "") : "");
  $("bCollect").disabled = !vids.files.length || busy; $("bTeach").disabled = !(p + n + u); $("bSeeYes").disabled = !p; $("seeYesT").textContent = p ? `「あり」の画像を見る（${p}枚）` : "「あり」の画像を見る";
  $("bYes").disabled = $("bNo").disabled = !fr.img; $("bLnOut").disabled = !(p + n) || busy; $("bLnIn").disabled = busy;
}
async function collect() {
  const list = pickedV.size ? Videos.files.filter(f => pickedV.has(f)) : Videos.files.slice();
  playing = false; Core.paused = false;
  try {
    flushCfg();
    const p = Learn.collect(list, vids.cfg.region, 100); say(`${list.length} 本の動画から候補を集めています。黄色い枠の中がバナーの範囲です`, 6); poll();
    const n = await p; vrefresh();
    if (!n) return say("新しい候補はありませんでした", 5);
    say(`${n} 枚を集めました`); teachDialog();
  } catch (e) { fail(e); }
}
async function teachOne(y) {
  if (!fr.img) return;
  try { await Videos.teach(Videos.files[vi], y); vrefresh(); say(y ? "この場面を「あり」に入れました" : "この場面を「なし」に入れました"); } catch (e) { fail(e); }
}
async function learnOut() {
  try {
    flushCfg(); say("学習データをまとめています…", 60);
    const r = await Learn.exportZip(vids.cfg), a = document.createElement("a"); a.href = URL.createObjectURL(r.blob); a.download = "banner-learn.zip"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    say(`banner-learn.zip に書き出しました（画像 ${r.n} 枚${Learn.model ? "と学習結果" : ""}）`, 8);
  } catch (e) { fail(e); }
}
$("fLearn").onchange = async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  playing = false; say("学習データを読み込んでいます…", 60);
  try {
    const r = await Learn.importZip(f), p = {region: r.region, threshold: r.threshold}; if (Learn.model) p.banner = "@learn";
    applyVideo(Videos.setCfg(p)); vshow(fr.n);
    say(`学習データを読み込みました（新しい画像 ${r.added} 枚）。` + (Learn.model ? "範囲としきい値も合わせました" : "「あり」「なし」を選んで学習してください"), 8);
  } catch (x) { fail(x); }
};
let tToken = 0, tShow = "all", tList = [], tAt = -1;
const KIND = {all: ["全部", () => true], none: ["まだ", s => s.y === null], yes: ["あり", s => s.y === 1], no: ["なし", s => s.y === 0]};
/* show: "all" は選別用（押すと あり/なし が切り替わる）。"yes" と "no" は見る用（押すと大きく表示） */
function teachDialog(show = "all") { playing = false; tShow = show; if (!$("tDlg").open) $("tDlg").showModal(); teachGrid().catch(fail); }
function teachHead() {
  const p = Learn.count(1), n = Learn.count(0), u = Learn.count(null), look = tShow === "yes" || tShow === "no";
  $("tH").textContent = look ? `「${KIND[tShow][0]}」の画像` : "バナーがある場面を選ぶ";
  $("tTxt").textContent = look ? "押すと大きく表示します。間違って入っているものは、大きくした画面で直せます。"
    : "キルバナーが写っている絵を押して「あり」にしてください（もう一度押すと「なし」）。全部選んだら、残りをまとめて「なし」にして学習します。";
  const S = $("tSeg"); S.textContent = "";
  for (const k in KIND) { const b = el("button", "", `${KIND[k][0]} ${Learn.list.filter(KIND[k][1]).length}`); b.type = "button"; b.setAttribute("aria-pressed", k === tShow); b.onclick = () => teachDialog(k); S.append(b); }
  $("bRestNo").textContent = `まだの ${u} 枚を全部「なし」にする`; $("bRestNo").hidden = look; $("bRestNo").disabled = !u; $("bTClear").hidden = look; $("bLearn").disabled = p < 5 || n < 5;
  $("bLearn").textContent = p < 5 ? `学習する（「あり」があと${5 - p}枚必要）` : n < 5 ? `学習する（「なし」があと${5 - n}枚必要）` : Learn.model && Learn.model.stamp !== Learn.stamp() ? "変えた内容で学習する" : "学習する";
}
async function teachGrid() {
  const my = ++tToken, G = $("tGrid"), look = tShow === "yes" || tShow === "no"; $("tView").hidden = true; G.hidden = false; tAt = -1; teachHead(); G.textContent = "";
  const rank = s => s.y === null ? 0 : s.y === 1 ? 1 : 2, order = look ? (a, b) => byName(a.v, b.v) || a.t - b.t : (a, b) => rank(a) - rank(b) || (b.s || 0) - (a.s || 0);
  tList = Learn.list.filter(KIND[tShow][1]).sort(order);
  if (!tList.length) { G.append(el("p", "", "まだ画像がありません")); return; }
  const paintOne = (d, s) => { d.className = "th " + (look ? "" : s.y === 1 ? "yes" : s.y === 0 ? "no" : ""); d.lastChild.textContent = look ? secs(s.t * 1000) : s.y === 1 ? "あり" : s.y === 0 ? "なし" : "？"; };
  const cells = tList.map((s, i) => {
    const d = el("button"); d.type = "button"; d.title = `${s.v}　${secs(s.t * 1000)}`; d.append(el("span")); paintOne(d, s); d._s = s; d._p = () => paintOne(d, s);
    d.onclick = look ? () => teachView(i).catch(fail) : async () => { await Learn.mark([s.id], s.y === 1 ? 0 : 1); paintOne(d, s); teachHead(); };
    G.append(d); return [d, s];
  });
  for (const [d, s] of cells) { const c = await Learn.thumb(s, vids.cfg.region); if (my !== tToken) return; d.prepend(c); }
}
/* 1枚を大きく表示。元の場面の全体に、バナーの範囲を枠で重ねる */
async function teachView(i) {
  if (!tList.length) return teachGrid();
  tAt = (i + tList.length) % tList.length; const s = tList[tAt], my = ++tToken, blob = await DB.get("kv", "s:" + s.id);
  if (!blob) throw new Error("画像が見つかりません");
  const b = await createImageBitmap(blob); if (my !== tToken) return b.close();
  const c = $("vwCv"), g = c.getContext("2d"), [x, y, w, h] = Detector.rect(vids.cfg.region, b.width, b.height); c.width = b.width; c.height = b.height; g.drawImage(b, 0, 0); b.close();
  g.lineWidth = 2; g.strokeStyle = "#5aff8c"; g.strokeRect(x, y, w, h);
  $("tGrid").hidden = true; $("tView").hidden = false;
  $("vwTxt").textContent = `${tAt + 1} / ${tList.length}　${s.v}　${secs(s.t * 1000)}`; $("bVFlip").textContent = s.y === 1 ? "「なし」に変える" : "「あり」に変える";
}
async function viewDone(fn, text) {
  const s = tList[tAt], at = tAt; if (!s) return;
  try { await fn(s); tList.splice(at, 1); teachHead(); $("tTxt").textContent = text; if (tList.length) await teachView(Math.min(at, tList.length - 1)); else await teachGrid(); } catch (e) { $("tDlg").close(); fail(e); }
}
$("bVBack").onclick = () => teachGrid().catch(fail);
$("bVPrev").onclick = () => teachView(tAt - 1).catch(fail); $("bVNext").onclick = () => teachView(tAt + 1).catch(fail);
$("bVFlip").onclick = () => { const y = tList[tAt].y === 1 ? 0 : 1; viewDone(s => Learn.mark([s.id], y), `「${y ? "あり" : "なし"}」に変えました。「変えた内容で学習する」を押すと、見分け方に反映されます。`); };
$("bVDel").onclick = () => viewDone(s => Learn.removeWhere(x => x.id === s.id), "学習データから消しました。「変えた内容で学習する」を押すと、見分け方に反映されます。");
document.addEventListener("keydown", e => {
  if (!$("tDlg").open || $("tView").hidden) return;
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); teachView(tAt + (e.key === "ArrowLeft" ? -1 : 1)).catch(fail); }
});
$("tDlg").addEventListener("cancel", e => { if (!$("tView").hidden) { e.preventDefault(); teachGrid().catch(fail); } });      // 大きく表示中の Esc は一覧に戻る
$("bRestNo").onclick = async () => { await Learn.mark(Learn.list.filter(s => s.y === null).map(s => s.id), 0); for (const d of $("tGrid").children) if (d._p) d._p(); teachHead(); };
$("bTClear").onclick = async () => {
  $("tDlg").close(); if (!await ask("学習データを全部消しますか？", `集めた ${Learn.list.length} 枚と、学習した見分け方を消します。元には戻せません。`, "全部消す", true)) return;
  try { await Learn.clear(); applyVideo(Videos.setCfg({})); vshow(fr.n); say("学習データを消しました"); } catch (e) { fail(e); }
};
$("bLearn").onclick = async () => {
  $("bLearn").disabled = true; $("bLearn").textContent = "学習しています…";
  try {
    const m = await Learn.train(vids.cfg.region); $("tDlg").close();
    applyVideo(Videos.setCfg({banner: "@learn"})); vshow(fr.n);
    say(`学習しました。「あり」${m.tp}枚中${m.hit}枚を検知、「なし」${m.tn}枚中${m.rej}枚を正しく除外`, 12);
  } catch (e) { $("tDlg").close(); fail(e); }
};
$("tDlg").addEventListener("close", () => { tToken++; vrefresh(); });
$("seek").oninput = e => { playing = false; hold = true; vshow(+e.target.value); };
$("banner").onchange = e => { sendCfg({banner: e.target.value}, 0); e.target.blur(); };
let shots = 0;
async function shoot() {
  if (!fr.img) return;
  const f = Videos.files[vi];
  try {
    const r = await Videos.capture(f);
    vcv.classList.remove("shot"); void vcv.offsetWidth; vcv.classList.add("shot");
    if (!r.added) return say("この場面はもう撮ってあります");
    await newImages(); poll();
    say(`撮りました（${++shots} 枚目）: ${r.name}`, 4);
  } catch (e) { fail(e); }
}
async function makeBanner() {
  playing = false;
  try { applyVideo(await Videos.makeBanner(Videos.files[vi])); await vshow(fr.n);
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
const pause = () => { Scan.pause(!Core.paused); poll(); };
const pickImg = () => $("fImg").click();
const actions = {bSave: saveDone, bBack: bringBack, bPrev: () => prev(), bNext: () => next(), bInfer: rerun,
  bHl: highlight, bUndo: undo, bClear: clearAll, bHead: toggleHead, bMissing: () => batch("missing"),
  bAll: () => batch("all"), bImport: pickImg, bImport2: pickImg, bRemove: removeImage, bPickDel: removePicked, bWipe: wipe,
  bTodo: () => setView("todo"), bDone: () => setView("done"), bSkip: () => setView("skip"), bMove: moveImages,
  bStore: storeDialog, bModel: () => $("fModel").click(), bModel0: builtinModel, bReload: reload,
  bExport: exportDialog, bUpdate: updateModel, bFtStop: () => { Model.stop = true; Model.worker.postMessage({op: "ftStop"}); }, bUnpatch: unpatch, bOnnx: onnxOut, bInZip: () => $("fZip").click(), bKeys: keyDialog,
  bUp: () => $("fVideo").click(), bVidDel: () => removeVideos([Videos.files[vi]]), bVidPick: () => removeVideos(Videos.files.filter(f => pickedV.has(f))),
  bVidClear: () => removeVideos(Videos.files.slice()), bBanner: () => $("fBanner").click(), bPlay: play, bShot: shoot, bMake: makeBanner,
  bBack5: () => skip(-5), bFwd5: () => skip(5), bTzIn: () => zoomTime(2), bTzOut: () => zoomTime(0.5),
  bDefaults: defaults, bScanAll: () => scan(Videos.files.slice()), bScanOne: () => scan(pickedV.size ? Videos.files.filter(f => pickedV.has(f)) : [Videos.files[vi]]),
  bScanStop: () => { Core.cancel = true; Scan.cancel(); }, bPause: pause, bLnPause: pause, bLnStop: () => { Learn.cancel = true; Scan.cancel(); },
  bLnOut: learnOut, bLnIn: () => $("fLearn").click(), bCollect: collect, bTeach: () => teachDialog(), bSeeYes: () => teachDialog("yes"), bYes: () => teachOne(1), bNo: () => teachOne(0),
  tabVideo: () => showTab("Video"), tabLabel: () => showTab("Label"),
  bStop: () => { Core.queue = []; poll(); }};
for (const id in actions) $(id).onclick = actions[id];

/* 操作の一覧: [名前, 説明, 動作, 初期のキー, 変えられない予備のキー, 押しっぱなしで繰り返すか] */
const CMDS = {
  Label: [
    ["save", "保存して次へ", saveDone, "s", "enter"], ["prev", "前の画像", prev, "a", "arrowleft", true], ["next", "次の画像", next, "d", "arrowright", true],
    ["undo", "ひとつ戻す", undo, "u", "", true], ["clear", "枠を全部消す", clearAll, "x"], ["del", "この画像を削除", removeImage, "delete"],
    ["infer", "推論しなおす", rerun, "i"], ["hl", "黄色ハイライトを検出", highlight, "g"], ["head", "頭の自動追加 ON / OFF", toggleHead, "h"],
    ...CLASSES.map((c, i) => ["c" + i, c.name + " を選ぶ", () => setCls(i), String(i + 1)]),
    ["missing", "ラベルの無い画像を推論", () => batch("missing"), "q"], ["all", "未確認の画像を0から推論", () => batch("all"), "r"],
    ["add", "画像を追加", pickImg, "f6"], ["reload", "保存先を読み直す", reload, "f5"]],
  Video: [
    ["play", "再生 / 停止", play, " "], ["shot", "この場面を撮る", shoot, "c"], ["back5", "5秒戻す", () => skip(-5), "j", "", true], ["fwd5", "5秒進む", () => skip(5), "l", "", true],
    ["stepb", "1コマ戻す", () => step(-1), "a", "arrowleft", true], ["stepf", "1コマ進む", () => step(1), "d", "arrowright", true],
    ["nextv", "次の動画", () => vopen(vi + 1), "n"], ["yes", "いまの場面はバナーあり", () => teachOne(1), "b"], ["no", "いまの場面はバナーなし", () => teachOne(0), "v"],
    ["delv", "この動画を一覧から外す", () => removeVideos([Videos.files[vi]]), "delete"]]};
let keymap = {};
try { keymap = JSON.parse(localStorage.getItem("keys") || "{}") || {}; } catch (e) { /* 初期のキーを使う */ }
const keyOf = (t, c) => keymap[t + "." + c[0]] ?? c[3];
const KEYNAME = {" ": "Space", arrowleft: "←", arrowright: "→", arrowup: "↑", arrowdown: "↓", delete: "Del", enter: "Enter", backspace: "BS", "": "なし"};
const keyName = k => KEYNAME[k] ?? (k.length === 1 || /^f\d+$/.test(k) ? k.toUpperCase() : k);
const normKey = e => { const k = e.key.toLowerCase(); return k === "process" || k === "unidentified" ? e.code.replace(/^(Key|Digit|Numpad)/, "").toLowerCase() : k; };
function showKeys() {
  for (const k of document.querySelectorAll("kbd[data-k]")) {
    const [t, id] = k.dataset.k.split("."), c = CMDS[t].find(c => c[0] === id), m = keyOf(t, c);
    k.textContent = [m, id === "save" || id === "prev" || id === "next" ? c[4] : ""].filter(Boolean).map(keyName).join(" / ") || "なし";
  }
}
let waiting = null;
function keyDialog() { waiting = null; keyRows(); $("kDlg").showModal(); }
function keyRows() {
  const L = $("kList"); L.textContent = "";
  for (const [t, title] of [["Label", "枠を直す"], ["Video", "動画を画像に"]]) {
    L.append(el("h3", "", title));
    for (const c of CMDS[t]) {
      const on = waiting && waiting[0] === t && waiting[1] === c, b = el("button", on ? "on" : "", on ? "キーを押す…" : keyName(keyOf(t, c))); b.type = "button";
      b.onclick = () => { waiting = on ? null : [t, c]; keyRows(); };
      const r = el("div", "k"); r.append(el("span", "", c[1] + (c[4] ? `（${keyName(c[4])} でも可）` : "")), b); L.append(r);
    }
  }
}
function assignKey(k) {
  const [t, c] = waiting, was = keyOf(t, c), other = CMDS[t].find(x => x !== c && keyOf(t, x) === k);
  if (["tab", "shift", "control", "alt", "meta", "capslock"].includes(k)) return;
  if (CMDS[t].some(x => x[4] === k) || (t === "Label" && k === " ")) { $("kTxt").textContent = `${keyName(k)} は決まった操作に使っているので選べません。`; return; }
  keymap[t + "." + c[0]] = k; if (other) keymap[t + "." + other[0]] = was;      // 重なったら入れ替える
  $("kTxt").textContent = `「${c[1]}」を ${keyName(k)} にしました。` + (other ? `「${other[1]}」は ${keyName(was)} に入れ替えました。` : "");
  try { localStorage.setItem("keys", JSON.stringify(keymap)); } catch (e) { /* 覚えられなくても使える */ }
  waiting = null; keyRows(); showKeys();
}
$("bKeyReset").onclick = () => { keymap = {}; waiting = null; try { localStorage.removeItem("keys"); } catch (e) { /* 何もしない */ } $("kTxt").textContent = "初期設定に戻しました。"; keyRows(); showKeys(); };
$("kDlg").addEventListener("cancel", e => { if (waiting) { e.preventDefault(); waiting = null; keyRows(); } });

addEventListener("keydown", e => {
  if (waiting && $("kDlg").open) { if (e.key !== "Escape") { e.preventDefault(); assignKey(normKey(e)); } return; }
  if (document.querySelector("dialog[open]")) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && tab === "Label") { e.preventDefault(); return undo(); }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const a = document.activeElement, onBtn = a && a.tagName === "BUTTON", k = normKey(e);
  if (a && (a.tagName === "SELECT" || (a.tagName === "INPUT" && k.startsWith("arrow")))) return;
  if (onBtn && (k === "enter" || k === " ")) return;
  if (k === "escape") { drag = null; reg = null; paint(); vdraw(); return; }
  if (tab === "Label" && k === " ") { space = true; e.preventDefault(); return; }
  const c = (CMDS[tab] || []).find(c => keyOf(tab, c) === k) || (CMDS[tab] || []).find(c => c[4] === k);
  if (!c) return;
  e.preventDefault();
  if (drag || (e.repeat && !c[5])) return;
  c[2](e);
});
addEventListener("keyup", e => { if (e.code === "Space") space = false; });
addEventListener("blur", () => { space = false; });
// マウスで押したボタンにフォーカスを残さない（次の Enter が保存になるように）
addEventListener("pointerup", e => { const b = e.target.closest && e.target.closest("button"); if (b) setTimeout(() => b.blur()); });
addEventListener("beforeunload", e => { if ((cur && cur.edited) || Core.scanJob.running || Learn.job.running || ftRun) e.preventDefault(); });

(async () => {
  try {
    try { await DB.open(); } catch (e) { throw new Error("ブラウザの中に保存できない設定になっています。シークレットウィンドウなら通常のウィンドウで開いてください"); }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    await Videos.init(); await Learn.init(); await Core.setStore(new IdbStore());
    try { const w = +localStorage.getItem("lw"); if (w) setWidth(w); } catch (e) { /* 初期の幅 */ }
    try { Model.conf = +localStorage.getItem("conf") || 0.25; } catch (e) { /* 既定値のまま */ }
    $("conf").value = Model.conf; $("confOut").textContent = Model.conf.toFixed(2);
    buildClasses(); showKeys(); buildSliders(Videos.state()); applyVideo(Videos.state());
    // 前回フォルダを使っていたら、もう一度開いてよいか確かめる（ブラウザの決まりで毎回許可が要る）
    const dir = await DB.get("kv", "dir").catch(() => null);
    if (dir) {
      const q = {mode: "readwrite"};
      try {
        if (await dir.queryPermission(q) === "granted" ||
            (await ask("前回のフォルダを開きますか？", `フォルダ「${dir.name}」の画像とラベルを続きから使います。`, "開く") && await dir.requestPermission(q) === "granted"))
          await Core.setStore(await DirStore.open(dir));
      } catch (e) { fail(new Error(`フォルダ「${dir.name}」を開けませんでした。保存先を選びなおしてください`)); }
    }
    showStore();
    await loadState();
    let last = ""; try { last = sessionStorage.getItem("tab"); } catch (e) { /* 覚えていなければ下で決める */ }
    showTab(TABS.includes(last) ? last : files.length ? "Label" : "Video");
    let want = ""; try { want = decodeURIComponent(location.hash.slice(1)); } catch (e) { /* 先頭から */ }
    const at = files.findIndex(f => f[0] === want), first = at >= 0 ? at : backTo();
    // 画面を先に使えるようにして、モデルは後から読む
    showModel("モデルを読み込んでいます…");
    const loading = Model.start();
    const shown = open(first);
    try { await loading; } catch (e) { showModel("モデル: 使えません"); return fail(new Error("モデルを読み込めませんでした（枠は手で描けます）。" + e.message)); }
    await shown; showModel(); refresh();
    if (cur && cur.loaded && cur.source === "none" && !cur.edited && !cur.boxes.length) open(idx);
  } catch (e) { fail(e); }
})();
