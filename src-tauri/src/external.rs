//! 문서 안 링크의 바깥 주소를 기본 프로그램(브라우저·메일)으로 열고, 최근 파일을 Finder 에서 보여 줍니다.
//!
//! - http, https, mailto 만 엽니다(대소문자 무시). 앞뒤 공백은 지우고, 제어 문자가 들어 있으면 거절합니다.
//!   PDF 안의 주소는 누구나 넣을 수 있으므로 파일·앱 전용 주소(`file:`, `javascript:` 등)를 열지 않습니다.
//! - `tauri-plugin-opener` 의 Rust 함수만 부릅니다. 플러그인을 등록하지 않고 화면에 여는 권한도 주지
//!   않으므로, 화면은 이 명령을 거쳐서만 주소를 엽니다.
//! - 화면이 사용자에게 주소를 보여 주고 확인을 받은 뒤에 부릅니다(계약).
//! - 파일 위치는 최근 파일 기록에 있는 경로만 보여 줍니다. 화면이 임의의 경로를 넘겨도 열지 않습니다.

use crate::error::CommandError;
use crate::recent::RecentStore;

/// 열어도 되는 주소 방식과, 방식 뒤에 와야 하는 앞머리입니다.
const ALLOWED: [(&str, &str); 3] = [("http", "//"), ("https", "//"), ("mailto", "")];

/// 주소를 검사해 열 주소(앞뒤 공백을 뺀 것)를 돌려줍니다. 열 수 없는 주소면 그 이유입니다.
pub fn checked_url(url: &str) -> Result<&str, String> {
    let url = url.trim();
    if url.chars().any(char::is_control) {
        return Err("주소에 제어 문자가 들어 있습니다".to_owned());
    }
    let (scheme, rest) = url
        .split_once(':')
        .ok_or_else(|| format!("주소 방식이 없습니다: {url}"))?;
    let allowed = ALLOWED.iter().any(|(name, prefix)| {
        scheme.eq_ignore_ascii_case(name)
            && rest
                .strip_prefix(prefix)
                .is_some_and(|body| !body.is_empty())
    });
    if allowed {
        Ok(url)
    } else {
        Err(format!(
            "열 수 없는 주소입니다(http, https, mailto 만 엽니다): {url}"
        ))
    }
}

/// 주소를 검사한 뒤 기본 프로그램으로 엽니다. 거절한 주소와 열기 실패는 `other` 오류입니다.
/// 프로그램을 띄우는 동안 잠깐 막힐 수 있으므로 블로킹 풀에서 부릅니다.
pub fn open(url: &str) -> Result<(), CommandError> {
    let url = checked_url(url).map_err(CommandError::other)?;
    tauri_plugin_opener::open_url(url, None::<&str>)
        .map_err(|error| CommandError::other(format!("주소를 열지 못했습니다: {error}")))
}

/// 최근 파일 기록에 있는 경로인지 확인합니다. 없으면 거절하는 이유입니다.
fn checked_recent<'a>(store: &RecentStore, path: &'a str) -> Result<&'a str, String> {
    if store.contains(path) {
        Ok(path)
    } else {
        Err(format!("최근 파일 기록에 없는 경로입니다: {path}"))
    }
}

/// 최근 파일 기록에 있는 파일을 Finder(다른 OS 는 기본 파일 관리자)에서 선택해 보여 줍니다.
/// 기록에 없는 경로는 `other` 오류이고, 파일이 없으면 `not-found` 입니다. 블로킹 풀에서 부릅니다.
pub fn reveal_recent(store: &RecentStore, path: &str) -> Result<(), CommandError> {
    const CONTEXT: &str = "파일 위치를 열지 못했습니다";
    let path = checked_recent(store, path).map_err(CommandError::other)?;
    tauri_plugin_opener::reveal_item_in_dir(path).map_err(|error| match error {
        tauri_plugin_opener::Error::Io(error) => CommandError::io(CONTEXT, &error),
        error => CommandError::other(format!("{CONTEXT}: {error}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 기록에 있는 경로만 받고, 기록에 없는 경로는 디스크에 있어도 거절합니다.
    #[test]
    fn reveals_only_recorded_paths() {
        let dir = tempfile::tempdir().unwrap();
        let store = RecentStore::new(dir.path().join("recent.json"));
        let path = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
        let (known, unknown) = (path("known.pdf"), path("unknown.pdf"));
        std::fs::write(&unknown, b"%PDF-1.7").unwrap();
        store.touch(&known, None).unwrap();

        assert_eq!(checked_recent(&store, &known), Ok(known.as_str()));
        assert!(checked_recent(&store, &unknown).is_err());
        assert!(checked_recent(&store, "").is_err());
        assert!(reveal_recent(&store, &unknown).is_err());
    }

    /// http·https·mailto 는 대소문자와 상관없이 받고 앞뒤 공백을 지웁니다.
    #[test]
    fn accepts_web_and_mail_addresses() {
        assert_eq!(
            checked_url("https://example.com/a?b=1"),
            Ok("https://example.com/a?b=1")
        );
        assert_eq!(
            checked_url("  HTTP://example.com  "),
            Ok("HTTP://example.com")
        );
        assert_eq!(
            checked_url("HttpS://example.com"),
            Ok("HttpS://example.com")
        );
        assert_eq!(
            checked_url("mailto:someone@example.com"),
            Ok("mailto:someone@example.com")
        );
        assert_eq!(checked_url("MAILTO:a@b.c"), Ok("MAILTO:a@b.c"));
    }

    /// 그 밖의 방식, 방식 없는 주소, 빈 주소, 제어 문자가 든 주소는 거절합니다.
    #[test]
    fn rejects_everything_else() {
        for url in [
            "",
            "   ",
            "example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ftp://example.com",
            "smb://server/share",
            "mpdf://open",
            "https:",
            "https:example.com",
            "https://",
            "mailto:",
            "https://example.com/\u{0}",
            "https://exa\nmple.com",
            "https://example.com/\u{7f}",
            "httpx://example.com",
            "xhttp://example.com",
        ] {
            assert!(checked_url(url).is_err(), "받으면 안 되는 주소: {url:?}");
        }
    }
}
