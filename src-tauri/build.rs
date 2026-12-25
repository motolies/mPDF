/// 실행 환경 요청(`MPDF_RUNTIME_MODE`)을 검사해 `MPDF_BUILD_RUNTIME_MODE` 로 빌드에 기록하고, Tauri 설정
/// (tauri.conf.json)을 검증해 앱 컨텍스트 생성에 필요한 산출물을 준비합니다.
///
/// 빌드 때 개발 요청을 기록해 두면 최적화한 개발 바이너리도 배포 앱 ID·저장소를 쓰지 않습니다
/// (`src/runtime_profile.rs`). 값이 바뀌면 다시 빌드합니다.
fn main() {
    println!("cargo:rerun-if-env-changed=MPDF_RUNTIME_MODE");
    let mode = std::env::var("MPDF_RUNTIME_MODE").unwrap_or_default();
    assert!(
        matches!(mode.as_str(), "" | "development"),
        "MPDF_RUNTIME_MODE 값 '{mode}' 을(를) 알 수 없습니다(비워 두거나 development)"
    );
    println!("cargo:rustc-env=MPDF_BUILD_RUNTIME_MODE={mode}");
    tauri_build::build()
}
