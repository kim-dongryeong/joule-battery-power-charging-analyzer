// Lightweight, contributor-friendly i18n for the viewer.
//
// Design: Korean is the source language and also the KEY — a locale file is just a flat JSON dict
// { "한국어 원문": "translation", ... }. To add a language a contributor copies web/locales/en.json,
// translates the values, and drops it in as web/locales/<code>.json (+ one line in locales/index.json).
// No key management, no build step. Untranslated strings gracefully fall back to Korean.
//
// Static UI is marked by putting `data-i18n` on a container (scope); at load we walk the text nodes
// and `title` attributes inside each scope and swap any exact-match Korean for its translation. We
// run once at load (the marked scopes are static HTML), and changing language just reloads the page.
// Dynamic JS strings can opt in via the exported `t('한국어')` (returns the translation or the Korean).

let dict = {}, patterns = [];   // patterns: regex fallbacks for interpolated strings (units/dates numbers can't be exact-keyed)
// 기본 언어 = 앱 설정에 저장된 언어, 없으면 macOS 선호 언어(서버의 /api/lang.js가 window.JOULE_LANG으로 넣어 줌).
// 2026-12-10 전에는 'ko' 고정이라 영어 macOS에서도 처음엔 한국어로 나왔다.
export const DEFAULT_LANG = (typeof window !== 'undefined' && window.JOULE_LANG) || 'ko';
const LANG = (() => { try { return localStorage.getItem('battLang') || DEFAULT_LANG; } catch { return DEFAULT_LANG; } })();

export function curLang() { return LANG; }
export function t(ko) { return dict[ko] || ko; }
// Translate a raw string (not a DOM node) — same exact-then-pattern logic as applyI18n's per-node
// path. For dynamically built strings that live OUTSIDE a [data-i18n] scope (e.g. the #projTags
// overlay appended to <body>), so the MutationObserver never sees them.
export function tr(s) {
  if (LANG === 'ko' || !s) return s;
  const k = s.trim();
  if (dict[k]) return s.replace(k, dict[k]);
  if (patterns.length && /[가-힣]/.test(s)) { let v = s; for (const [re, rep] of patterns) v = v.replace(re, rep); return v; }
  return s;
}
export function setLang(l) { try { localStorage.setItem('battLang', l); } catch { /* ignore */ } location.reload(); }

// available languages: served list, falling back to the two we ship
export async function listLangs() {
  const base = [['ko', '한국어'], ['en', 'English']];
  try {
    const arr = await (await fetch('/locales/index.json')).json();
    if (Array.isArray(arr) && arr.length) return arr.map(x => [x.code, x.name]);
  } catch { /* ignore */ }
  return base;
}

export async function initI18n() {
  if (LANG && LANG !== 'ko') {
    try { dict = await (await fetch(`/locales/${LANG}.json`)).json(); } catch { dict = {}; }
    try { patterns = (dict._patterns || []).map(([re, rep]) => [new RegExp(re, 'gu'), rep]); } catch { patterns = []; }
  }
  applyI18n(document);
}

// Translate all text nodes + title attributes inside every [data-i18n] scope under `root`.
let applying = false;
export function applyI18n(root) {
  if (LANG === 'ko' || !root || applying) return;
  const scopes = root.matches && root.matches('[data-i18n]') ? [root] : [];
  if (root.querySelectorAll) root.querySelectorAll('[data-i18n]').forEach(s => scopes.push(s));
  if (!scopes.length) return;
  applying = true;   // guard so our own DOM writes don't re-trigger the observer into extra work
  try {
    for (const scope of scopes) {
      for (const el of [scope, ...scope.querySelectorAll('[title], [aria-label], [placeholder]')]) {
        for (const attr of ['title', 'aria-label', 'placeholder']) {   // 화면에 안 보이는 aria-label도 번역(음성 안내)
          const o = el.getAttribute && el.getAttribute(attr);
          if (o && dict[o.trim()]) el.setAttribute(attr, dict[o.trim()]);
        }
      }
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      const nodes = []; let n;
      while ((n = walker.nextNode())) nodes.push(n);
      for (const tn of nodes) {
        const raw = tn.nodeValue, k = raw.trim();
        if (!k) continue;
        // IMPORTANT: only WRITE nodeValue when the value actually changes. Setting nodeValue to an
        // identical string still fires a characterData MutationObserver record, which re-invokes
        // applyI18n → sets it again → infinite loop. This bites whenever a translation equals its key
        // (e.g. "3D" → "3D"), so the change-guard here is load-bearing, not just an optimization.
        if (dict[k]) { const nv = raw.replace(k, dict[k]); if (nv !== raw) tn.nodeValue = nv; continue; }   // whole-node exact match (pure labels)
        if (patterns.length && /[가-힣]/.test(raw)) {                        // fallback: regex patterns (interpolated units/dates)
          let v = raw; for (const [re, rep] of patterns) v = v.replace(re, rep);
          if (v !== raw) tn.nodeValue = v;
        }
      }
    }
  } finally { applying = false; }
}

// Keep dynamic (JS-rendered) content translated: re-apply on any DOM change inside the marked scopes.
export function observeI18n() {
  if (LANG === 'ko' || typeof MutationObserver === 'undefined') return;
  const obs = new MutationObserver(muts => {
    if (applying) return;
    const seen = new Set();
    for (const m of muts) {
      const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      const scope = el && el.closest && el.closest('[data-i18n]');
      if (scope && !seen.has(scope)) { seen.add(scope); applyI18n(scope); }
    }
  });
  document.querySelectorAll('[data-i18n]').forEach(s => obs.observe(s, { childList: true, subtree: true, characterData: true }));
}
