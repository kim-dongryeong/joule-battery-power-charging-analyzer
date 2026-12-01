// 용량(mAh) 읽기·기존 기록 정리·수위 기준 전환 테스트 — `npm test`
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCapacity, parseCondition, isLowCapacity } from '../lib/battery.js';
import { readSamples, sanitizeCapacity, buildReport } from '../lib/report.js';
import { chargeStats } from '../lib/chargeRates.js';
import { buildSpans } from '../lib/bucketRates.js';

// macOS 27.0.1 (26A434) 실측 원문 — 2026-12-01
const MAC27 = `  |   "MaxCapacity" = 100
  |   "CurrentCapacity" = 41
  |   "BatteryData" = {"FullChargeCapacity"=4414,"NominalChargeCapacity"=4541,"FullyCharged"=0,"AvgTimeToEmpty"=116,"RemainingCapacity"=1752,"AbsoluteCapacity"=0,"MaxCapacity"=100,"DesignCapacity"=4629,"CurrentCapacity"=41,"BatteryPower"=18446744073709543128,"TrueRemainingCapacity"=0}`;

test('readCapacity: macOS 27은 BatteryData의 mAh와 두 건강도를 읽는다', () => {
  assert.deepEqual(readCapacity(MAC27), { rawCap: 1752, rawMax: 4414, design: 4629, nominal: 4541,
    capSrc: 'BatteryData', healthPct: 95.4, healthNominalPct: 98.1 });
});
test('readCapacity: 예전 최상위 항목이 있으면 그 쌍을 우선한다', () => {
  const c = readCapacity(`"AppleRawCurrentCapacity" = 3492\n"AppleRawMaxCapacity" = 4637\n"DesignCapacity" = 4629\n${MAC27}`);
  assert.equal(c.rawCap, 3492); assert.equal(c.rawMax, 4637); assert.equal(c.capSrc, null); assert.equal(c.healthPct, 100.2);
});
test('readCapacity: 한쪽만 있으면 다른 출처와 섞지 않고, 퍼센트는 mAh로 쓰지 않는다', () => {
  const mixed = readCapacity(`"AppleRawMaxCapacity" = 4637\n${MAC27}`);
  assert.deepEqual([mixed.rawCap, mixed.rawMax], [1752, 4414]);
  const pctOnly = readCapacity('"CurrentCapacity" = 41\n"MaxCapacity" = 100');
  assert.deepEqual([pctOnly.rawCap, pctOnly.rawMax, pctOnly.healthPct], [null, null, null]);
});
test('readCapacity: Intel은 최상위 mAh를 쓰고, 중첩된 dict의 같은 이름은 무시한다', () => {
  const intel = readCapacity('"CurrentCapacity" = 3000\n"MaxCapacity" = 5000\n"DesignCapacity" = 6000');
  assert.deepEqual([intel.rawCap, intel.rawMax, intel.healthPct], [3000, 5000, 83.3]);
  const nested = readCapacity('"BatteryData" = {"Life"={"FullChargeCapacity"=9999},"RemainingCapacity"=1000,"FullChargeCapacity"=4000}');
  assert.deepEqual([nested.rawCap, nested.rawMax], [1000, 4000]);
});

const spJson = v => JSON.stringify({ SPPowerDataType: [{ _name: 'sppower_ac_charger_information' },
  { _name: 'spbattery_information', sppower_battery_health_info: { sppower_battery_cycle_count: 98, sppower_battery_health: v } }] });
test('parseCondition: macOS 판정을 그대로 옮긴다', () => {
  assert.equal(parseCondition(spJson('Good')), '정상');
  for (const v of ['Fair', 'Poor', 'Check Battery']) assert.equal(parseCondition(spJson(v)), '서비스 권장');
});
test('parseCondition: 읽지 못했거나 모르는 값이면 정상이라고 하지 않는다', () => {
  for (const bad of ['', 'not json', '{}', 'null', '{"SPPowerDataType":[]}', '{"SPPowerDataType":[null]}', spJson(undefined), spJson('Something New'), spJson('toString')])
    assert.equal(parseCondition(bad), '확인할 수 없음', bad);
});
test('isLowCapacity: 80% 미만만 안내하고, 건강도를 모르면 안내하지 않는다', () => {
  assert.deepEqual([79.9, 80, 95, null, undefined].map(isLowCapacity), [true, false, false, false, false]);
});

const rec = (t, pct, o = {}) => ({ t, pct, ac: false, charging: false, watts: 5, ...o });
const old = (t, pct, cap) => rec(t, pct, { rawCap: cap, rawMax: 4000, design: 4600, healthPct: 87 });
const bad = (t, pct) => rec(t, pct, { rawCap: pct, rawMax: 100, design: null, healthPct: null });
const neu = (t, pct, cap) => rec(t, pct, { rawCap: cap, rawMax: 4000, design: 4600, healthPct: 87, nominal: 4500, healthNominalPct: 97.8, capSrc: 'BatteryData' });

test('readSamples: 잘못된 mAh는 빼고 정수 수위는 남기며 파일은 바꾸지 않는다', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'joule-')), 's.jsonl');
  const body = [old(60, 75, 2860), bad(120, 72)].map(r => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(f, body);
  const [a, b] = readSamples(f);
  assert.equal(a.rawCap, 2860);
  assert.deepEqual([b.rawCap, b.rawMax, b.pct, b.capBad], [null, null, 72, true]);
  assert.equal(fs.readFileSync(f, 'utf8'), body);
});
test('buildReport: 기준이 바뀌는 곳에서 선을 끊고 변경 시점을 알린다', () => {
  const s = [old(0, 75, 2860), old(60, 75, 2856), bad(120, 75), bad(180, 75), neu(240, 75, 2848), neu(300, 75, 2844)].map(sanitizeCapacity);
  const r = buildReport(s);
  assert.deepEqual(r.runs.map(x => x.points.map(p => p.t)), [[0, 60], [120, 180], [240, 300]]);
  assert.deepEqual(r.capChange, { t: 120, day: 0 });
  // 75 → 71.2%로 바뀌는 것은 실제 방전이 아니다: 같은 기준끼리의 0.1%p + 0.1%p만 남아야 한다
  const drop = r.buckets.reduce((a, b) => a + (b.pctPerMin || 0) * b.minutes, 0);
  assert.ok(drop < 0.5, `drop=${drop}`);
  assert.equal(buildReport([neu(0, 75, 2848), neu(60, 75, 2844)]).capChange, null);
});
test('방전·충전 속도: 기준이 다른 쌍의 차이를 세지 않는다', () => {
  const spans = buildSpans([old(0, 72, 2860), old(60, 72, 2856), neu(120, 72, 2800), neu(180, 72, 2796)], { level: 'rawcap', gLin: 300 });
  assert.equal(spans.length, 2);
  const chg = [bad(0, 70), neu(60, 72, 2960)].map(sanitizeCapacity).map(x => ({ ...x, charging: true, ac: true }));
  assert.deepEqual(chargeStats(chg, 'rawcap').global.byBand, {});
  assert.notDeepEqual(chargeStats(chg, 'pct').global.byBand, {});   // 정수% 모드는 기준이 같으므로 그대로 계산
});
