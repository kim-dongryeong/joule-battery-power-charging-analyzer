// macOS 선호 언어로 정하는 기본 UI 언어 — 2026-12-10.
// 사용자가 언어를 고른 적이 없으면(새로 설치한 맥) 이 값으로 시작한다. 그 전에는 "ko" 고정이라
// 영어 macOS에 처음 설치해도 한국어로 나왔다(kdr 지적). 규칙은 Rust src-tauri/src/i18n.rs의
// system_lang()과 같다: 첫 번째 선호 언어가 한국어면 "ko", 그 밖의 언어는 모두 "en".
// macOS가 아니거나(defaults 없음) 읽지 못하면 Intl/LANG 환경변수로, 그것도 없으면 "ko".
import { execFileSync } from 'node:child_process';

export function langFromList(text) {
  const m = String(text || '').match(/[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*/);
  if (!m) return null;
  return /^ko/i.test(m[0]) ? 'ko' : 'en';
}

let cached = null;
export function systemLang() {
  if (cached) return cached;
  let l = null;
  try { l = langFromList(execFileSync('/usr/bin/defaults', ['read', '-g', 'AppleLanguages'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] })); } catch { /* not macOS */ }
  if (!l) { try { l = langFromList(process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale); } catch { /* ignore */ } }
  cached = l || 'ko';
  return cached;
}
