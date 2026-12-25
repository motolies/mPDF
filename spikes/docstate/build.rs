//! 시험 도우미가 쓰는 작업 폴더(`CARGO_TARGET_TMPDIR`)를 이 checkout 의 `target/tmp` 아래로 정합니다.

/// 작업 폴더를 만들고 컴파일 환경 변수로 넘깁니다.
fn main() {
    let manifest = std::env::var("CARGO_MANIFEST_DIR").unwrap();
    let root = std::path::Path::new(&manifest).join("../..").canonicalize().unwrap();
    let work = root.join("target/tmp/docstate-spike-work");
    std::fs::create_dir_all(&work).unwrap();
    println!("cargo:rustc-env=CARGO_TARGET_TMPDIR={}", work.display());
    println!("cargo:rerun-if-changed=build.rs");
}
