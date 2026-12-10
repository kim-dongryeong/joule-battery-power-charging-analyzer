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

/// macOS에서 고른 첫 번째 선호 언어 — 2026-12-10.
/// 설정(tray.json)에 언어가 아직 없으면(새로 설치한 맥) 이 값을 쓴다. 그 전에는 "ko"로 고정이라,
/// 영어 macOS에 처음 설치해도 첫 실행의 기록 동의 창과 메뉴가 한국어로 나왔다(kdr 지적).
/// 한국어면 "ko", 그 밖의 언어는 모두 "en"(네이티브 문구는 두 언어만 둔다). 서버(lib/sysLang.js)도
/// 같은 규칙으로 정하므로 뷰어·팝오버·메뉴가 같은 언어로 시작한다.
pub fn system_lang() -> &'static str {
    static LANG: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();
    LANG.get_or_init(|| {
        let out = std::process::Command::new("/usr/bin/defaults").args(["read", "-g", "AppleLanguages"]).output();
        let first = out.ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
            .and_then(|s| s.split(|c: char| !(c.is_ascii_alphanumeric() || c == '-')).find(|w| !w.is_empty()).map(|w| w.to_ascii_lowercase()));
        match first {
            Some(w) if w.starts_with("ko") => "ko",
            Some(_) => "en",
            None => "ko",   // 읽지 못하면 예전 동작(한국어) 유지
        }
    })
}
