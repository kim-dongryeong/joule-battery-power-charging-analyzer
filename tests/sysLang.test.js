// 기본 UI 언어 = macOS 선호 언어 목록의 첫 항목(2026-12-10). Rust i18n::system_lang()과 같은 규칙.
import test from 'node:test';
import assert from 'node:assert/strict';
import { langFromList } from '../lib/sysLang.js';

test('defaults read -g AppleLanguages 출력의 첫 언어로 정한다', () => {
  assert.equal(langFromList('(\n    "en-KR",\n    "ko-KR"\n)'), 'en');
  assert.equal(langFromList('(\n    "ko-KR",\n    "en-US"\n)'), 'ko');
  assert.equal(langFromList('(\n    ko\n)'), 'ko');
  assert.equal(langFromList('(\n    "ja-JP"\n)'), 'en');   // 한국어가 아니면 영어(번역은 두 언어만 있음)
  assert.equal(langFromList('(\n    "zh-Hans-KR"\n)'), 'en');
});
test('LANG 환경변수·Intl 로캘 형식도 읽는다', () => {
  assert.equal(langFromList('ko_KR.UTF-8'), 'ko');
  assert.equal(langFromList('en-US'), 'en');
});
test('읽을 것이 없으면 null(호출하는 쪽이 다음 방법으로 넘어감)', () => {
  assert.equal(langFromList(''), null);
  assert.equal(langFromList(null), null);
});
