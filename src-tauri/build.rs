/// 실행 환경 요청(`MPDF_RUNTIME_MODE`)을 검사해 `MPDF_BUILD_RUNTIME_MODE` 로 빌드에 기록하고, Tauri 설정
/// (tauri.conf.json)을 검증해 앱 컨텍스트 생성에 필요한 산출물을 준비합니다.
///
/// 빌드 때 개발 요청을 기록해 두면 최적화한 개발 바이너리도 배포 앱 ID·저장소를 쓰지 않습니다
/// (`src/runtime_profile.rs`). 값이 바뀌면 다시 빌드합니다.
///
/// 공식 릴리스 빌드 표시(`MPDF_BUILD_UPDATER=1`)도 함께 기록합니다. 인앱 업데이터는 이 표시가 있는 빌드에서만
/// 켜집니다(`src/updater.rs`).
///
/// 이 빌드를 만든 checkout 경로는 개발용 빌드(디버그 프로필, 개발 요청, `tauri dev`)에만 넣습니다. 공개하는 배포
/// 바이너리에 빌드한 사람의 경로가 남지 않도록, 넣을지를 `mpdf_embed_checkout` cfg 로 알립니다(`src/runtime_profile.rs`).
fn main() {
    println!("cargo:rerun-if-env-changed=MPDF_RUNTIME_MODE");
    let mode = std::env::var("MPDF_RUNTIME_MODE").unwrap_or_default();
    assert!(
        matches!(mode.as_str(), "" | "development"),
        "MPDF_RUNTIME_MODE 값 '{mode}' 을(를) 알 수 없습니다(비워 두거나 development)"
    );
    println!("cargo:rustc-env=MPDF_BUILD_RUNTIME_MODE={mode}");
    println!("cargo:rerun-if-env-changed=MPDF_BUILD_UPDATER");
    let updater = std::env::var("MPDF_BUILD_UPDATER").unwrap_or_default();
    assert!(
        matches!(updater.as_str(), "" | "1"),
        "MPDF_BUILD_UPDATER 값 '{updater}' 을(를) 알 수 없습니다(비워 두거나 1)"
    );
    println!("cargo:rustc-env=MPDF_BUILD_UPDATER={updater}");
    println!("cargo:rustc-check-cfg=cfg(mpdf_embed_checkout)");
    let debug = std::env::var("PROFILE").is_ok_and(|profile| profile == "debug");
    if debug || mode == "development" || tauri_build::is_dev() {
        println!("cargo:rustc-cfg=mpdf_embed_checkout");
    }
    tauri_build::build()
}
