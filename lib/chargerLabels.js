// 충전기 별명(라벨) — 사용자가 지정한 modelKey → 별명 사전을 charger-labels.json(사용자 데이터
// 폴더, 개인 파일)에 보관한다. adapters.json과 같은 tmp+rename 최선노력 쓰기 관례를 따른다.
// 병합 로직(mergeLabel)만 순수함수로 분리 — 테스트는 tests/chargerLabels.test.js.
import fs from 'node:fs';
import path from 'node:path';
import { userDataDir } from './paths.js';

const fileOf = () => path.join(userDataDir(), 'charger-labels.json');

export function readLabels() {
  try { return JSON.parse(fs.readFileSync(fileOf(), 'utf8')); } catch { return {}; }
}

// 순수함수: 기존 사전에 하나를 병합한다. label이 빈 문자열/공백뿐이면 그 key를 삭제(별명 해제).
export function mergeLabel(labels, key, label) {
  const out = { ...labels };
  const trimmed = String(label ?? '').trim();
  if (trimmed) out[key] = trimmed;
  else delete out[key];
  return out;
}

export function writeLabels(labels) {
  const f = fileOf();
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(labels, null, 1));
    fs.renameSync(tmp, f);
  } catch { /* best-effort — 잃어도 라벨 하나뿐, 다음 저장에서 재시도 */ }
}

// server.js가 쓰는 원샷 헬퍼: 읽기→병합→쓰기 후 최신 사전을 반환한다.
export function setLabel(key, label) {
  const labels = mergeLabel(readLabels(), key, label);
  writeLabels(labels);
  return labels;
}

// ---- 충전기 종류 직접 지정(2026-12-04) ----------------------------------------------------------
// modelKey → 'powerbank' | 'charger'. 자동 판정(chargerStats.js powerBankVerdict)은 증거가 있을 때만
// 태그를 붙이므로, 증거가 없는 기기(예: 단순 5V 충전기인지 보조배터리인지 기록만으론 모르는 것)는
// kdr가 직접 지정한다. 직접 지정한 값이 자동 판정보다 우선한다. 파일은 charger-kinds.json.
export const KINDS = ['powerbank', 'charger'];
const kindsFile = () => path.join(userDataDir(), 'charger-kinds.json');
export function readKinds() {
  try { return JSON.parse(fs.readFileSync(kindsFile(), 'utf8')); } catch { return {}; }
}
// 순수함수: 알 수 없는 값·빈 값이면 그 key를 삭제(자동 판정으로 되돌림).
export function mergeKind(kinds, key, kind) {
  const out = { ...kinds };
  if (KINDS.includes(kind)) out[key] = kind;
  else delete out[key];
  return out;
}
export function writeKinds(kinds) {
  const f = kindsFile();
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(kinds, null, 1));
    fs.renameSync(tmp, f);
  } catch { /* best-effort */ }
}
export function setKind(key, kind) {
  const kinds = mergeKind(readKinds(), key, kind);
  writeKinds(kinds);
  return kinds;
}
// 순수함수: 집계 행 위에 직접 지정 값을 덮어쓴다. 자동 판정 결과는 autoPowerBank로 남겨 둔다.
export function applyKind(row, kind) {
  if (!KINDS.includes(kind)) return row;
  return { ...row, kind, autoPowerBank: row.isPowerBank, autoBasis: row.powerBankBasis ?? null, isPowerBank: kind === 'powerbank', powerBankBasis: 'user' };
}
