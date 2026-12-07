// 英語口2「特訓」モード（追加モジュール）
// app2.js には手を入れず、ホーム画面へのボタン追加と全画面オーバーレイで実装する。
// 既存の仕組みの再利用:
// - 音声認識は ./whisper-engine.js の capture() をテスト画面と同じ呼び方で使う
// - お手本音声はアプリと同じ Cache Storage「eigokuchi-audio-v1」(キー https://audio.invalid/<file>)
//   を共有し、無いときだけ Supabase Storage の eigokuchi-audio から取得する
// - 教材データはアプリが IndexedDB「eigokuchi」に保存した content:v1 を優先し、
//   無ければ Supabase REST から読む
// - 正誤判定はテストと同じ正規化（短縮形の展開を両側に適用）をそのまま写したもの
// - 進捗は eigokuchi_session_state に tokkun: で始まるキーで保存する
//   （テスト回数・日記には一切加算しない）

"use strict";

/* ---------- 正誤判定（テストと共通の正規化） ---------- */
function normalizeAnswer(e) {
  let t = String(e).toLowerCase().trim();
  t = t.replace(/[’‘]/g, "'").replace(/[.!?,;:"“”]/g, " ");
  const n = {
    "you're": "you are", "i'm": "i am", "he's": "he is", "she's": "she is",
    "it's": "it is", "we're": "we are", "they're": "they are",
    "these're": "these are", "those're": "those are", "that's": "that is",
    "there's": "there is", "what's": "what is", "don't": "do not",
    "doesn't": "does not", "didn't": "did not", "can't": "cannot",
    "won't": "will not", "isn't": "is not", "aren't": "are not",
    "wasn't": "was not", "weren't": "were not", "let's": "let us"
  };
  t = t.split(/\s+/).map((r) => {
    const i = n[r];
    if (i !== void 0) return i;
    if (r.endsWith("'s") && r.length > 2) return r.slice(0, -2) + " is";
    if (r.endsWith("'re") && r.length > 3) return r.slice(0, -3) + " are";
    return r;
  }).join(" ");
  return t.replace(/\s+/g, " ").trim();
}
function judgeEqual(input, answer) {
  return normalizeAnswer(input) === normalizeAnswer(answer);
}
// 規定回数に達したときの合否。rate は null（気にしない）か 0.5 / 0.8。
function decideClear(done, correct, reps, rate) {
  if (done < reps) return false;
  if (rate === null || rate === undefined) return true;
  return correct / reps >= rate;
}

/* ---------- 基本設定・セッション ---------- */
let CFG = null;
async function loadConfig() {
  if (CFG) return CFG;
  const res = await fetch("./config.json", { cache: "no-cache" });
  if (!res.ok) throw new Error("config.json を読み込めませんでした");
  CFG = await res.json();
  return CFG;
}
function storageKeyFor(cfg) {
  const ref = new URL(cfg.supabase_url).hostname.split(".")[0];
  return "sb-" + ref + "-auth-token";
}
function readSession(cfg) {
  try {
    const raw = localStorage.getItem(storageKeyFor(cfg));
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || !s.access_token || !s.user || !s.user.id) return null;
    return s;
  } catch { return null; }
}
async function waitSession(cfg, timeoutMs) {
  const start = Date.now();
  let s = readSession(cfg);
  const fresh = (x) => x && (!x.expires_at || x.expires_at * 1000 > Date.now() + 15000);
  if (fresh(s)) return s;
  // アプリ側の自動更新で新しいトークンに差し替わるのを少し待つ
  while (Date.now() - start < (timeoutMs || 6000)) {
    await new Promise((r) => setTimeout(r, 500));
    s = readSession(cfg);
    if (fresh(s)) return s;
  }
  return s;
}
async function rest(cfg, path, opts) {
  const session = await waitSession(cfg, 3000);
  const headers = {
    apikey: cfg.anon_key,
    "Content-Type": "application/json"
  };
  if (session) headers.Authorization = "Bearer " + session.access_token;
  const res = await fetch(cfg.supabase_url + path, { ...(opts || {}), headers: { ...headers, ...((opts && opts.headers) || {}) } });
  return res;
}

/* ---------- 教材データ ---------- */
function audioName(lessonId, lang, idx) {
  return "l" + String(lessonId).padStart(2, "0") + "-" + lang + "-" + idx + "-st.mp3";
}
function buildSentences(lessons, sentences) {
  const byLesson = new Map();
  for (const s of sentences) {
    const arr = byLesson.get(s.lesson_id) || [];
    arr.push(s);
    byLesson.set(s.lesson_id, arr);
  }
  const out = [];
  const sortedLessons = [...lessons].sort((a, b) => a.id - b.id);
  for (const l of sortedLessons) {
    const arr = (byLesson.get(l.id) || []).slice().sort((a, b) => a.idx - b.idx);
    for (const s of arr) {
      out.push({
        key: l.id + "-" + s.idx,
        lessonId: l.id,
        idx: s.idx,
        ja: s.ja,
        en: s.en,
        audioEn: audioName(l.id, "en", s.idx),
        audioJa: audioName(l.id, "ja", s.idx),
        lessonTitle: l.title
      });
    }
  }
  return out;
}
function idbRead(key) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    setTimeout(() => finish(undefined), 2500);
    try {
      const req = indexedDB.open("eigokuchi", 1);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction("kv", "readonly").objectStore("kv").get(key);
          tx.onsuccess = () => { db.close(); finish(tx.result); };
          tx.onerror = () => { db.close(); finish(undefined); };
        } catch { db.close(); finish(undefined); }
      };
      req.onerror = () => finish(undefined);
      req.onblocked = () => finish(undefined);
    } catch { finish(undefined); }
  });
}
let CONTENT = null;
async function loadContent(cfg) {
  if (CONTENT) return CONTENT;
  const cached = await idbRead("content:v1").catch(() => undefined);
  if (cached && Array.isArray(cached.lessons) && Array.isArray(cached.sentences) && cached.sentences.length > 0) {
    CONTENT = buildSentences(cached.lessons, cached.sentences);
    return CONTENT;
  }
  const [lr, sr] = await Promise.all([
    rest(cfg, "/rest/v1/eigokuchi_lessons?select=id,title,grammar&order=id.asc"),
    rest(cfg, "/rest/v1/eigokuchi_sentences?select=lesson_id,idx,ja,en&order=lesson_id.asc,idx.asc")
  ]);
  if (!lr.ok || !sr.ok) throw new Error("教材を読み込めませんでした");
  const lessons = await lr.json();
  const sentences = await sr.json();
  CONTENT = buildSentences(lessons, sentences);
  return CONTENT;
}

/* ---------- お手本音声（アプリとキャッシュ共有） ---------- */
const AUDIO_CACHE = "eigokuchi-audio-v1";
const audioUrls = new Map();
async function getAudioUrl(cfg, file) {
  const hit = audioUrls.get(file);
  if (hit) return hit;
  const fake = "https://audio.invalid/" + file;
  let blob = null;
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const m = await cache.match(fake);
    if (m) blob = await m.blob();
  } catch { /* キャッシュが無ければ取得へ */ }
  if (!blob) {
    const res = await rest(cfg, "/storage/v1/object/eigokuchi-audio/" + encodeURIComponent(file));
    if (!res.ok) throw new Error("音声を取得できませんでした");
    blob = await res.blob();
    try {
      const cache = await caches.open(AUDIO_CACHE);
      await cache.put(fake, new Response(blob.slice(0), { headers: { "Content-Type": "audio/mpeg" } }));
    } catch { /* 保存できなくても再生は続ける */ }
  }
  const url = URL.createObjectURL(blob);
  audioUrls.set(file, url);
  return url;
}

/* ---------- 進捗の保存（通常／おさらい／クリア済みを分けて持つ） ---------- */
const KEY_MAIN = "tokkun:main";
const KEY_CLEARED = "tokkun:cleared";
const KEY_REVIEW = "tokkun:review";
const LS_PREFIX = "eigokuchi2:tokkun:";
const store = {
  main: null,          // {key, settings, done, correct, failedBefore, updatedAt}
  cleared: [],         // [sentenceKey]
  review: {},          // {sentenceKey: {settings, done, correct, failedBefore, updatedAt}}
  loaded: false
};
function lsRead(name) {
  try {
    const raw = localStorage.getItem(LS_PREFIX + name);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch { return null; }
}
function lsWrite(name, value) {
  try { localStorage.setItem(LS_PREFIX + name, JSON.stringify(value)); } catch { /* 保存できなくても続ける */ }
}
function stamp() { return new Date().toISOString(); }
let saveChain = Promise.resolve();
function queueSave(cfg, key, value) {
  const name = key.replace("tokkun:", "");
  lsWrite(name, value);
  saveChain = saveChain.then(async () => {
    try {
      const session = await waitSession(cfg, 3000);
      if (!session) return;
      await fetch(cfg.supabase_url + "/rest/v1/eigokuchi_session_state?on_conflict=user_id,key", {
        method: "POST",
        headers: {
          apikey: cfg.anon_key,
          Authorization: "Bearer " + session.access_token,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify([{ user_id: session.user.id, key, value, updated_at: stamp() }])
      });
    } catch { /* 次の保存で再試行される */ }
  });
  return saveChain;
}
function saveMain(cfg) { if (store.main) { store.main.updatedAt = stamp(); queueSave(cfg, KEY_MAIN, store.main); } }
function saveCleared(cfg) { queueSave(cfg, KEY_CLEARED, { v: 1, keys: store.cleared, updatedAt: stamp() }); }
function saveReview(cfg) { queueSave(cfg, KEY_REVIEW, { v: 1, items: store.review, updatedAt: stamp() }); }
async function loadProgress(cfg) {
  if (store.loaded) return store;
  const local = {
    main: lsRead("main"),
    cleared: lsRead("cleared"),
    review: lsRead("review")
  };
  let remote = {};
  try {
    const res = await rest(cfg, "/rest/v1/eigokuchi_session_state?select=key,value,updated_at&key=in.(%22tokkun:main%22,%22tokkun:cleared%22,%22tokkun:review%22)");
    if (res.ok) {
      const rows = await res.json();
      for (const r of rows) remote[r.key.replace("tokkun:", "")] = r.value;
    }
  } catch { /* ローカルの控えで続ける */ }
  const pick = (name) => {
    const l = local[name];
    const r = remote[name];
    if (l && r) return (Date.parse(r.updatedAt || 0) >= Date.parse(l.updatedAt || 0)) ? r : l;
    return r || l || null;
  };
  const m = pick("main");
  if (m && typeof m.key === "string" && m.settings) store.main = m;
  const c = pick("cleared");
  if (c && Array.isArray(c.keys)) store.cleared = c.keys.filter((k) => typeof k === "string");
  const rv = pick("review");
  if (rv && rv.items && typeof rv.items === "object") store.review = rv.items;
  store.loaded = true;
  return store;
}

/* ---------- 画面（オーバーレイ） ---------- */
const CSS = `
#tokkun-overlay{position:fixed;inset:0;z-index:70;background:var(--bg);color:var(--text);display:none;flex-direction:column;height:100dvh;font-family:inherit}
#tokkun-overlay.tk-open{display:flex}
.tk-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 16px 8px}
.tk-back{display:inline-flex;align-items:center;gap:4px;min-height:44px;border:1px solid var(--border);background:var(--surface);color:var(--accent);border-radius:9999px;padding:0 16px;font-size:14px;font-weight:500;cursor:pointer}
.tk-title{font-size:16px;font-weight:700}
.tk-head-right{min-width:64px;text-align:right;font-size:13px;font-weight:600;color:var(--dim)}
.tk-body{flex:1;min-height:0;overflow-y:auto;padding:4px 20px 20px;display:flex;flex-direction:column}
.tk-label{font-size:14px;font-weight:700;color:var(--dim);margin:14px 0 6px}
.tk-chips{display:flex;gap:8px}
.tk-chip{flex:1;min-height:44px;border-radius:12px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:16px;font-weight:600;padding:0 8px;cursor:pointer}
.tk-chip.tk-on{border-color:var(--accent);background:var(--accent);color:#fff}
.tk-btn{display:block;width:100%;min-height:48px;border-radius:12px;font-size:18px;font-weight:700;cursor:pointer;margin-top:10px;padding:0 16px}
.tk-btn-primary{background:var(--accent);color:#fff;border:0}
.tk-btn-outline{background:var(--surface);color:var(--accent);border:2px solid var(--accent)}
.tk-btn:disabled{opacity:.4;cursor:not-allowed}
.tk-note{font-size:14px;color:var(--dim);margin-top:10px;line-height:1.6}
.tk-error{font-size:14px;color:var(--bad);font-weight:600;margin-top:10px;line-height:1.6}
.tk-row{display:block;width:100%;text-align:left;border:1px solid var(--border);background:var(--surface);border-radius:12px;padding:12px 14px;margin-top:8px;cursor:pointer}
.tk-row .tk-row-ja{font-size:16px;font-weight:700}
.tk-row .tk-row-en{font-size:14px;color:var(--dim);margin-top:2px}
.tk-row .tk-row-badge{font-size:12px;font-weight:700;color:var(--accent);margin-top:4px}
.tk-row-choice{display:flex;gap:8px;margin-top:8px}
.tk-practice{flex:1;min-height:0;display:flex;flex-direction:column;padding:4px 20px 0}
.tk-ja{font-size:26px;font-weight:700;line-height:1.5;margin-top:10px}
.tk-en{font-size:22px;font-weight:600;color:var(--accent);line-height:1.5;margin-top:10px}
.tk-status{margin-top:22px;font-size:20px;font-weight:800;text-align:center;min-height:30px}
.tk-result{margin-top:14px;text-align:center;min-height:86px}
.tk-mark{font-size:44px;font-weight:900;line-height:1.1}
.tk-mark-ok{color:var(--good)}
.tk-mark-ng{color:var(--bad)}
.tk-heard{font-size:17px;margin-top:6px;line-height:1.5;overflow-wrap:anywhere}
.tk-count{margin-top:auto;text-align:center;font-size:18px;font-weight:700;font-variant-numeric:tabular-nums;padding:10px 0 4px}
.tk-banner{margin-top:12px;background:var(--sky);border-radius:12px;padding:10px 14px;font-size:14px;line-height:1.6}
.tk-foot{flex-shrink:0;border-top:1px solid var(--border);padding:12px 20px calc(12px + env(safe-area-inset-bottom));display:flex}
.tk-stop{flex:1;min-height:48px;border-radius:12px;border:2px solid var(--bad);background:var(--surface);color:var(--bad);font-size:18px;font-weight:700;cursor:pointer}
.tk-big-msg{font-size:22px;font-weight:800;text-align:center;margin-top:28px;line-height:1.6}
`;
let overlay = null;
let uiSettings = { model: true, reps: 80, rate: null };
try {
  const savedUi = JSON.parse(localStorage.getItem(LS_PREFIX + "ui") || "null");
  if (savedUi && typeof savedUi === "object") {
    if (typeof savedUi.model === "boolean") uiSettings.model = savedUi.model;
    if ([30, 50, 80].includes(savedUi.reps)) uiSettings.reps = savedUi.reps;
    if (savedUi.rate === null || savedUi.rate === 0.5 || savedUi.rate === 0.8) uiSettings.rate = savedUi.rate;
  }
} catch { /* 既定値で続ける */ }
function persistUi() { try { localStorage.setItem(LS_PREFIX + "ui", JSON.stringify(uiSettings)); } catch { /* 続ける */ } }
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function ensureOverlay() {
  if (overlay) return overlay;
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);
  overlay = document.createElement("div");
  overlay.id = "tokkun-overlay";
  overlay.setAttribute("aria-label", "特訓");
  document.body.appendChild(overlay);
  return overlay;
}
function openOverlay() { ensureOverlay().classList.add("tk-open"); }
function closeOverlay() { if (overlay) overlay.classList.remove("tk-open"); }
function head(title, rightText, onBack) {
  const h = el("div", "tk-head");
  const back = el("button", "tk-back", "← 戻る");
  back.type = "button";
  back.addEventListener("click", onBack);
  h.appendChild(back);
  h.appendChild(el("div", "tk-title", title));
  h.appendChild(el("div", "tk-head-right", rightText || ""));
  return h;
}
function chips(options, current, onPick) {
  const wrap = el("div", "tk-chips");
  for (const opt of options) {
    const b = el("button", "tk-chip" + (Object.is(opt.value, current) ? " tk-on" : ""), opt.label);
    b.type = "button";
    b.setAttribute("aria-pressed", Object.is(opt.value, current) ? "true" : "false");
    b.addEventListener("click", () => onPick(opt.value));
    wrap.appendChild(b);
  }
  return wrap;
}
function settingsLabel(s) {
  const rate = s.rate === null ? "正答率は気にしない" : "正答率 " + Math.round(s.rate * 100) + "%";
  return (s.model ? "お手本あり" : "お手本なし") + "・" + s.reps + "回・" + rate;
}

/* ---------- 設定画面 ---------- */
function byKey(content, key) { return content.find((s) => s.key === key) || null; }
function indexOfKey(content, key) { return content.findIndex((s) => s.key === key); }
function renderSettings(cfg, content) {
  const ov = ensureOverlay();
  ov.innerHTML = "";
  ov.appendChild(head("特訓", "", () => { stopSession(); closeOverlay(); }));
  const body = el("div", "tk-body");
  body.appendChild(el("div", "tk-label", "音声"));
  body.appendChild(chips(
    [{ label: "お手本あり", value: true }, { label: "お手本なし", value: false }],
    uiSettings.model,
    (v) => { uiSettings.model = v; persistUi(); renderSettings(cfg, content); }
  ));
  body.appendChild(el("div", "tk-label", "回数"));
  body.appendChild(chips(
    [{ label: "30", value: 30 }, { label: "50", value: 50 }, { label: "80", value: 80 }],
    uiSettings.reps,
    (v) => { uiSettings.reps = v; persistUi(); renderSettings(cfg, content); }
  ));
  body.appendChild(el("div", "tk-label", "正答率"));
  body.appendChild(chips(
    [{ label: "50％", value: 0.5 }, { label: "80％", value: 0.8 }, { label: "気にしない", value: null }],
    uiSettings.rate,
    (v) => { uiSettings.rate = v; persistUi(); renderSettings(cfg, content); }
  ));
  const fresh = el("button", "tk-btn tk-btn-primary", "最初から");
  fresh.type = "button";
  fresh.disabled = content.length === 0;
  fresh.addEventListener("click", () => {
    const settings = { ...uiSettings };
    store.main = { key: content[0].key, settings, done: 0, correct: 0, failedBefore: false, updatedAt: stamp() };
    queueSave(cfg, KEY_MAIN, store.main);
    startPractice(cfg, content, "main", content[0].key, settings, store.main);
  });
  body.appendChild(fresh);
  const resume = el("button", "tk-btn tk-btn-outline");
  resume.type = "button";
  if (store.main && byKey(content, store.main.key)) {
    const n = indexOfKey(content, store.main.key) + 1;
    resume.textContent = "途中から（第" + n + "問・" + store.main.done + "／" + store.main.settings.reps + "回）";
    resume.disabled = false;
    resume.addEventListener("click", () => {
      startPractice(cfg, content, "main", store.main.key, store.main.settings, store.main);
    });
  } else {
    resume.textContent = "途中から";
    resume.disabled = true;
  }
  body.appendChild(resume);
  const review = el("button", "tk-btn tk-btn-outline");
  review.type = "button";
  review.textContent = store.cleared.length > 0 ? "おさらい（" + store.cleared.length + "問）" : "おさらい";
  review.disabled = store.cleared.length === 0;
  review.addEventListener("click", () => renderReviewPicker(cfg, content, ""));
  body.appendChild(review);
  if (store.main && byKey(content, store.main.key)) {
    const s = byKey(content, store.main.key);
    const note = el("p", "tk-note",
      "いまの進み具合：第" + (indexOfKey(content, store.main.key) + 1) + "問（" + s.ja + "）を " +
      store.main.done + "／" + store.main.settings.reps + "回、正解 " + store.main.correct + "回。" +
      "設定は " + settingsLabel(store.main.settings) + " です。");
    body.appendChild(note);
  }
  if (store.cleared.length > 0) {
    body.appendChild(el("p", "tk-note", "クリア済みは " + store.cleared.length + " 問です。「おさらい」から選んで練習できます。"));
  } else {
    body.appendChild(el("p", "tk-note", "問題をクリアすると、「おさらい」で選べるようになります。"));
  }
  ov.appendChild(body);
}

/* ---------- おさらいの問題選択 ---------- */
let reviewExpanded = null;
function renderReviewPicker(cfg, content, noteMsg) {
  const ov = ensureOverlay();
  ov.innerHTML = "";
  ov.appendChild(head("おさらい", store.cleared.length + "問", () => renderSettings(cfg, content)));
  const body = el("div", "tk-body");
  if (noteMsg) body.appendChild(el("p", "tk-banner", noteMsg));
  body.appendChild(el("p", "tk-note", "クリアした問題だけが並んでいます。選ぶと、選んだ設定で0回から始まります。途中のおさらいは「続きから」も選べます。"));
  const ordered = content.filter((s) => store.cleared.includes(s.key));
  for (const s of ordered) {
    const prog = store.review[s.key];
    const row = el("button", "tk-row");
    row.type = "button";
    const ja = el("div", "tk-row-ja", "第" + (indexOfKey(content, s.key) + 1) + "問　" + s.ja);
    const en = el("div", "tk-row-en", s.en);
    row.appendChild(ja);
    row.appendChild(en);
    if (prog) {
      row.appendChild(el("div", "tk-row-badge", "途中です（" + prog.done + "／" + prog.settings.reps + "回・正解 " + prog.correct + "回）"));
    }
    row.addEventListener("click", () => {
      if (prog) {
        reviewExpanded = reviewExpanded === s.key ? null : s.key;
        renderReviewPicker(cfg, content, "");
      } else {
        const p = { settings: { ...uiSettings }, done: 0, correct: 0, failedBefore: false, updatedAt: stamp() };
        store.review[s.key] = p;
        saveReview(cfg);
        startPractice(cfg, content, "review", s.key, p.settings, p);
      }
    });
    body.appendChild(row);
    if (prog && reviewExpanded === s.key) {
      const choice = el("div", "tk-row-choice");
      const cont = el("button", "tk-chip tk-on", "続きから");
      cont.type = "button";
      cont.addEventListener("click", () => startPractice(cfg, content, "review", s.key, prog.settings, prog));
      const fromZero = el("button", "tk-chip", "0回から");
      fromZero.type = "button";
      fromZero.addEventListener("click", () => {
        const p = { settings: { ...uiSettings }, done: 0, correct: 0, failedBefore: false, updatedAt: stamp() };
        store.review[s.key] = p;
        saveReview(cfg);
        startPractice(cfg, content, "review", s.key, p.settings, p);
      });
      choice.appendChild(cont);
      choice.appendChild(fromZero);
      body.appendChild(choice);
    }
  }
  ov.appendChild(body);
}

/* ---------- 練習の実行 ---------- */
let session = null;
function stopSession() {
  const S = session;
  if (!S) return;
  S.stopped = true;
  session = null;
  if (S.job && typeof S.job.cancel === "function") { try { S.job.cancel(); } catch { /* 終了処理を続ける */ } }
  if (S.audio) { try { S.audio.pause(); } catch { /* 続ける */ } }
  if (S.audioWait) { const w = S.audioWait; S.audioWait = null; w(); }
}
function startPractice(cfg, content, kind, key, settings, prog) {
  stopSession();
  const S = {
    cfg, content, kind, key,
    settings: { model: !!settings.model, reps: settings.reps, rate: settings.rate },
    done: prog.done || 0,
    correct: prog.correct || 0,
    failedBefore: !!prog.failedBefore,
    stopped: false,
    job: null,
    audio: document.createElement("audio"),
    audioWait: null,
    els: {}
  };
  S.audio.preload = "auto";
  session = S;
  openOverlay();
  renderPracticeShell(S);
  runLoop(S);
}
function renderPracticeShell(S) {
  const ov = ensureOverlay();
  ov.innerHTML = "";
  const sentence = byKey(S.content, S.key);
  const n = indexOfKey(S.content, S.key) + 1;
  ov.appendChild(head("特訓", "第" + n + "問／全" + S.content.length + "問", () => exitPractice(S)));
  const body = el("div", "tk-practice");
  if (S.failedBefore) {
    body.appendChild(el("div", "tk-banner", "前回は正答率に届きませんでした。もう一度挑戦です。"));
  }
  const ja = el("div", "tk-ja", sentence ? sentence.ja : "");
  const en = el("div", "tk-en", sentence ? sentence.en : "");
  const status = el("div", "tk-status", "準備中…");
  const result = el("div", "tk-result");
  const mark = el("div", "tk-mark", "");
  const heard = el("div", "tk-heard", "");
  result.appendChild(mark);
  result.appendChild(heard);
  const count = el("div", "tk-count", "");
  body.appendChild(ja);
  body.appendChild(en);
  body.appendChild(status);
  body.appendChild(result);
  body.appendChild(count);
  ov.appendChild(body);
  const foot = el("div", "tk-foot");
  const stop = el("button", "tk-stop", "やめる");
  stop.type = "button";
  stop.addEventListener("click", () => exitPractice(S));
  foot.appendChild(stop);
  ov.appendChild(foot);
  S.els = { status, mark, heard, count };
  updateCount(S);
}
function exitPractice(S) {
  if (session !== S) return;
  stopSession();
  // 進捗は判定のたびに保存済み。ここでは画面を戻すだけ。
  if (S.kind === "review") renderReviewPicker(S.cfg, S.content, "");
  else renderSettings(S.cfg, S.content);
}
function setStatus(S, msg) { if (S.els.status) S.els.status.textContent = msg; }
function updateCount(S) {
  if (S.els.count) S.els.count.textContent = S.done + " / " + S.settings.reps + " 回（正解 " + S.correct + "）";
}
function clearResult(S) {
  if (S.els.mark) { S.els.mark.textContent = ""; S.els.mark.className = "tk-mark"; }
  if (S.els.heard) S.els.heard.textContent = "";
}
function showResult(S, text, ok) {
  if (S.els.mark) {
    S.els.mark.textContent = ok ? "○" : "×";
    S.els.mark.className = "tk-mark " + (ok ? "tk-mark-ok" : "tk-mark-ng");
  }
  if (S.els.heard) S.els.heard.textContent = text;
}
function sleepInterruptible(S, ms) {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      if (S.stopped || Date.now() - start >= ms) resolve();
      else setTimeout(tick, 100);
    };
    tick();
  });
}
async function playModel(S, sentence) {
  try {
    const url = await getAudioUrl(S.cfg, sentence.audioEn);
    if (S.stopped) return;
    const a = S.audio;
    a.src = url;
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; S.audioWait = null; resolve(); } };
      S.audioWait = fin;
      a.onended = fin;
      a.onerror = fin;
      const p = a.play();
      if (p && typeof p.catch === "function") p.catch(() => { if (S.els.heard) S.els.heard.textContent = "お手本を再生できませんでした"; fin(); });
      setTimeout(fin, 20000);
    });
  } catch {
    if (S.els.heard) S.els.heard.textContent = "お手本を再生できませんでした";
    await sleepInterruptible(S, 600);
  }
}
async function captureOnce(S) {
  let engine;
  try {
    engine = await import("./whisper-engine.js");
  } catch { return null; }
  if (S.stopped) return "";
  const job = { cancel: () => {}, stop: () => {} };
  S.job = job;
  let heard = null;
  let got = false;
  try {
    await engine.capture(job, {
      model: localStorage.getItem("eigokuchi2:model") || "tiny",
      active: () => session === S && !S.stopped && S.job === job,
      status: (state, msg) => {
        if (S.stopped || S.job !== job) return;
        if (state === "listening") setStatus(S, "話してください");
        else if (state === "stopping") setStatus(S, "判定中");
        else if (state === "starting") setStatus(S, msg || "準備中…");
      },
      result: (value) => {
        if (!S.stopped && S.job === job) { heard = value; got = true; }
      }
    });
  } catch { return null; }
  finally { if (S.job === job) S.job = null; }
  if (S.stopped) return "";
  return got ? (heard || "") : "";
}
function saveProgressFor(S) {
  if (S.kind === "main") {
    store.main = { key: S.key, settings: S.settings, done: S.done, correct: S.correct, failedBefore: S.failedBefore, updatedAt: stamp() };
    queueSave(S.cfg, KEY_MAIN, store.main);
  } else {
    store.review[S.key] = { settings: S.settings, done: S.done, correct: S.correct, failedBefore: S.failedBefore, updatedAt: stamp() };
    saveReview(S.cfg);
  }
}
async function runLoop(S) {
  while (!S.stopped && session === S) {
    if (S.done >= S.settings.reps) { await finishQuestion(S); return; }
    const sentence = byKey(S.content, S.key);
    if (!sentence) { exitPractice(S); return; }
    clearResult(S);
    if (S.settings.model) {
      setStatus(S, "お手本を聞いてください");
      await playModel(S, sentence);
      if (S.stopped || session !== S) return;
      clearResult(S);
    }
    setStatus(S, "準備中…");
    const text = await captureOnce(S);
    if (S.stopped || session !== S) return;
    if (text === null) {
      setStatus(S, "音声入力でエラーがありました");
      if (S.els.heard) S.els.heard.textContent = "もう一度どうぞ";
      await sleepInterruptible(S, 1300);
      continue;
    }
    if (!text) {
      setStatus(S, "聞き取れませんでした");
      if (S.els.heard) S.els.heard.textContent = "もう一度どうぞ";
      await sleepInterruptible(S, 1300);
      continue;
    }
    const ok = judgeEqual(text, sentence.en);
    S.done += 1;
    if (ok) S.correct += 1;
    showResult(S, text, ok);
    setStatus(S, ok ? "正解です" : "不正解です");
    updateCount(S);
    saveProgressFor(S);
    await sleepInterruptible(S, 1500);
  }
}
async function finishQuestion(S) {
  const rate = S.settings.rate;
  const achieved = S.done > 0 ? S.correct / S.done : 0;
  const pass = decideClear(S.done, S.correct, S.settings.reps, rate);
  if (!pass) {
    S.done = 0;
    S.correct = 0;
    S.failedBefore = true;
    saveProgressFor(S);
    renderPracticeShell(S);
    setStatus(S, "正答率に届きませんでした（" + Math.round(achieved * 100) + "%）。最初からやり直します");
    await sleepInterruptible(S, 2200);
    if (!S.stopped && session === S) runLoop(S);
    return;
  }
  if (S.kind === "review") {
    delete store.review[S.key];
    saveReview(S.cfg);
    const keep = S;
    stopSession();
    renderReviewPicker(keep.cfg, keep.content, "クリアしました！");
    return;
  }
  // 通常の特訓: クリア済みに加えて次の問題へ
  if (!store.cleared.includes(S.key)) {
    store.cleared.push(S.key);
    saveCleared(S.cfg);
  }
  const idx = indexOfKey(S.content, S.key);
  const next = S.content[idx + 1];
  if (next) {
    S.key = next.key;
    S.done = 0;
    S.correct = 0;
    S.failedBefore = false;
    saveProgressFor(S);
    renderPracticeShell(S);
    setStatus(S, "クリア！ 次の問題に進みます");
    await sleepInterruptible(S, 1800);
    if (!S.stopped && session === S) runLoop(S);
  } else {
    // 全問クリア: 通常進捗は消して完了画面へ
    store.main = null;
    try { localStorage.removeItem(LS_PREFIX + "main"); } catch { /* 続ける */ }
    try {
      const cfg = S.cfg;
      const sess = await waitSession(cfg, 2000);
      if (sess) {
        await fetch(cfg.supabase_url + "/rest/v1/eigokuchi_session_state?user_id=eq." + sess.user.id + "&key=eq." + encodeURIComponent(KEY_MAIN), {
          method: "DELETE",
          headers: { apikey: cfg.anon_key, Authorization: "Bearer " + sess.access_token }
        });
      }
    } catch { /* ローカルは消えているので次回に再同期される */ }
    const keep = S;
    stopSession();
    const ov = ensureOverlay();
    ov.innerHTML = "";
    ov.appendChild(head("特訓", "", () => renderSettings(keep.cfg, keep.content)));
    const body = el("div", "tk-body");
    body.appendChild(el("div", "tk-big-msg", "全問クリアしました！"));
    body.appendChild(el("p", "tk-note", "クリアした問題は「おさらい」から何度でも練習できます。"));
    ov.appendChild(body);
  }
}

/* ---------- 入口（ホーム画面へのボタン追加と起動） ---------- */
async function openTokkun() {
  openOverlay();
  const ov = ensureOverlay();
  ov.innerHTML = "";
  ov.appendChild(head("特訓", "", () => closeOverlay()));
  const body = el("div", "tk-body");
  body.appendChild(el("p", "tk-note", "読み込み中…"));
  ov.appendChild(body);
  try {
    const cfg = await loadConfig();
    const results = await Promise.all([loadContent(cfg), loadProgress(cfg)]);
    renderSettings(cfg, results[0]);
  } catch (e) {
    ov.innerHTML = "";
    ov.appendChild(head("特訓", "", () => closeOverlay()));
    const b2 = el("div", "tk-body");
    b2.appendChild(el("p", "tk-error", "読み込めませんでした。通信状態を確認して、もう一度試してください。"));
    const retry = el("button", "tk-btn tk-btn-primary", "もう一度試す");
    retry.type = "button";
    retry.addEventListener("click", () => openTokkun());
    b2.appendChild(retry);
    ov.appendChild(b2);
  }
}
function ensureEntryButton() {
  if (!document.body) return;
  if (document.getElementById("tokkun-entry")) return;
  const buttons = Array.from(document.querySelectorAll("button"));
  const inOverlay = (b) => overlay && overlay.contains(b);
  const spanText = (b, text) => Array.from(b.querySelectorAll("span")).some((s) => s.textContent.trim() === text);
  const listenBtn = buttons.find((b) => !inOverlay(b) && spanText(b, "聞き流し"));
  if (!listenBtn || !listenBtn.parentElement) return;
  const siblings = Array.from(listenBtn.parentElement.querySelectorAll(":scope > button"));
  const testBtn = siblings.find((b) => spanText(b, "テスト"));
  const hasCalendar = siblings.some((b) => b.textContent.indexOf("カレンダー") !== -1);
  if (!testBtn || !hasCalendar) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = "tokkun-entry";
  btn.className = testBtn.className;
  const s1 = document.createElement("span");
  s1.className = "text-2xl font-bold";
  s1.textContent = "特訓";
  const s2 = document.createElement("span");
  s2.className = "mt-1 block text-sm opacity-80";
  s2.textContent = "一文ずつ、繰り返し発音して口に覚えさせる";
  btn.appendChild(s1);
  btn.appendChild(s2);
  btn.addEventListener("click", () => openTokkun());
  listenBtn.after(btn);
}
function bootTokkun() {
  ensureEntryButton();
  let scheduled = false;
  const observer = new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; ensureEntryButton(); });
  });
  observer.observe(document.body, { childList: true, subtree: true });
}
if (typeof window !== "undefined" && typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bootTokkun);
  else bootTokkun();
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = { normalizeAnswer, judgeEqual, decideClear, buildSentences };
}
