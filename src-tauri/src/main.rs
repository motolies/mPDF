// 릴리스 빌드에서 Windows 콘솔 창이 함께 뜨지 않게 합니다.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// 앱 진입점입니다. 실제 구성은 라이브러리의 `run` 에 있습니다.
fn main() {
    mpdf_lib::run();
}
