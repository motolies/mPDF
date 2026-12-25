//! 창 제목입니다. 탭 줄을 숨겼을 때 문서 이름과 저장하지 않은 변경 표시를 창 제목으로 보입니다.
//!
//! 기본 제목은 실행 환경이 정한 값(배포 "mPDF", 개발 실행 "mPDF Dev · <checkout>", `runtime_profile`)을
//! 그대로 쓰고, 문서가 있으면 그 앞에 문서 이름을 붙입니다.

/// 저장하지 않은 변경이 있을 때 제목 앞에 붙이는 표시입니다.
const DIRTY_MARK: &str = "● ";

/// 창 제목을 만듭니다. 문서 이름이 없거나 비어 있으면 기본 제목이고, 있으면 `"<이름> — <기본 제목>"`,
/// 저장하지 않은 변경이 있으면 그 앞에 `"● "` 를 붙입니다.
pub fn document_title(base: &str, name: Option<&str>, dirty: bool) -> String {
    let Some(name) = name.map(str::trim).filter(|name| !name.is_empty()) else {
        return base.to_owned();
    };
    let mark = if dirty { DIRTY_MARK } else { "" };
    format!("{mark}{name} — {base}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 문서가 없으면 기본 제목, 있으면 이름과 기본 제목, 저장하지 않은 변경이면 표시를 붙입니다.
    #[test]
    fn builds_titles_around_the_base_title() {
        assert_eq!(document_title("mPDF", None, false), "mPDF");
        assert_eq!(document_title("mPDF", None, true), "mPDF");
        assert_eq!(document_title("mPDF", Some("  "), true), "mPDF");
        assert_eq!(
            document_title("mPDF", Some("책.pdf"), false),
            "책.pdf — mPDF"
        );
        assert_eq!(
            document_title("mPDF", Some("책.pdf"), true),
            "● 책.pdf — mPDF"
        );
    }

    /// 개발 실행의 제목 머리말은 그대로 남습니다.
    #[test]
    fn keeps_the_development_base_title() {
        assert_eq!(
            document_title("mPDF Dev · reading-comfort", Some("책.pdf"), true),
            "● 책.pdf — mPDF Dev · reading-comfort"
        );
    }
}
