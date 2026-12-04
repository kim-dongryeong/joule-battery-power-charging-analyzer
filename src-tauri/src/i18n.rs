// 네이티브 문구(메뉴바 메뉴·대화상자·알림)의 언어 — 2026-12-04.
// 뷰어·팝오버는 web/locales/<lang>.json으로 번역되지만, Rust가 직접 만드는 메뉴·osascript 대화상자·알림은
// 늘 한국어였다(kdr 지적: 영어 버전에 한국어가 남음). 팝오버에서 고른 언어(localStorage battLang)를
// 팝오버가 tray.json의 "lang"에도 저장하므로, 여기서는 그 값만 읽는다. 한국어가 아니면 영어를 쓴다
// (네이티브 문구는 이 두 언어만 둔다 — 다른 언어 번역 파일이 추가돼도 한국어보다는 영어가 낫다).
pub fn english() -> bool {
    crate::live::load_cfg().lang != "ko"
}
/// 지금 언어에 맞는 문구 하나를 고른다.
pub fn l<'a>(ko: &'a str, en: &'a str) -> &'a str {
    if english() { en } else { ko }
}
