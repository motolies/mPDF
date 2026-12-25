# 버전 변경 완료 조건

- 버전을 올리는 작업은 **버전 변경을 구현 커밋에 amend 하고 그 커밋을 가리키는 로컬 annotated tag 를 생성하는 것까지** 수행합니다. 사용자가 버전 변경과 커밋을 요청하면 태그 생성도 함께 수행합니다.
- 태그는 브랜치 이름이 아니라 버전 변경이 완료된 커밋에 붙이며, 이름은 `vX.Y.Z` 형식을 사용합니다. 예: 앱 버전 `0.1.1` → 태그 `v0.1.1`.
- 구현 변경을 먼저 커밋하고, `pnpm release:prepare X.Y.Z`로 버전을 동기화한 뒤 변경 내용을 검증하고 `git commit --amend --no-edit`로 구현 커밋에 합칩니다. 버전만 바꾼 커밋을 따로 만들지 않습니다. 작업 트리가 깨끗한 상태에서 `pnpm release:tag`로 태그를 생성합니다.
- 버전이 든 파일은 `package.json`, `src-tauri/tauri.conf.json`, 루트 `Cargo.toml`의 `[workspace.package]`, `Cargo.lock`의 `mpdf`·`mpdf-core`·`mpdf-update` 항목입니다. 일부만 손으로 바꾸지 않고 `release:prepare`로 함께 맞춥니다.
- amend 는 아직 push 하지 않은 커밋에만 합니다. 합칠 구현 커밋이 이미 push 됐으면 버전 변경을 별도 커밋으로 만듭니다.
- 버전을 올릴 때 `pnpm release X.Y.Z`는 쓰지 않습니다. 이 명령은 버전 변경을 별도 커밋으로 만듭니다. `release:prepare` → amend → `release:tag` → `release:check` → `release:macos` 를 차례로 실행합니다.
- 이미 같은 태그가 있다면 annotated tag인지와 대상 커밋을 확인합니다. 다른 커밋을 가리키는 기존 태그를 임의로 삭제하거나 이동하지 않습니다. 사용자가 태그를 만든 커밋의 amend 를 지시했고 그 태그가 원격에 없으면, 로컬 태그를 새 커밋에 다시 만들고 이미 만든 `release/vX.Y.Z` 결과물도 다시 빌드합니다.
- 완료 보고 전 앱·Rust·JavaScript 버전 일치, 태그 이름·종류·대상 커밋, 작업 트리 상태를 확인합니다. 태그 생성 또는 검증에 실패하면 버전 변경 작업을 완료로 보고하지 않습니다.
- 원격 push와 릴리스 게시·패키징은 별도 요청이 있을 때 수행합니다.
- `pnpm release:publish` 는 게시를 요청받았을 때만 위 순서의 마지막에 실행합니다. 태그 push·릴리스 생성·파일 첨부를 손으로 하지 않고 이 명령으로 하며, `pnpm release:publish --dry-run` 으로 할 일을 먼저 확인합니다.

상세 절차는 [패키징 가이드](agent-docs/패키징.md#7-버전-올리기)를 따릅니다.

# 화면 조작 원칙

- 화살표·PageUp/PageDown·Home/End 는 포커스가 어디에 있든 **쪽을 넘깁니다.** 그 키를 다른 일에 쓰는 자리(글자 입력란, 열린 메뉴·대화상자, 쪽 개요, 선택한 주석, Tab 으로 들어간 사이드바 목록, 키보드로 들어간 슬라이더)는 [제품 스펙 5.4절](agent-docs/mPDF-제품-스펙.md#54-화살표-키-원칙-확정)의 표가 기준입니다.
- 새 조작부에 화살표로 항목 사이를 옮기는 동작(roving tabindex 등)을 넣지 않습니다. 도구 막대와 탭 줄은 Tab 이 건너뛰고, 단추는 마우스와 단축키로 씁니다.
- 예외 자리를 늘려야 하면 스펙의 표를 먼저 고치고 사용자에게 확인합니다. 판정 코드는 `src/chrome/nav-keys.ts` 한 곳에 둡니다.

# 서명 키

- 릴리스는 여러 앱이 함께 쓰는 통일 인증서 `motolies`로 서명합니다. **이 저장소에서 `pnpm signing:setup` 으로 새 인증서를 만들지 않습니다.** 새로 만들면 통일이 깨집니다. 키체인에 없으면 저장소 밖 보관 위치의 백업을 `pnpm signing:import --bundle ~/.ssh/motolies-apps` 로 가져옵니다([패키징 1절](agent-docs/패키징.md#1-처음-한-번)).
- `pnpm signing:setup`·`signing:import`·`signing:export` 는 로그인 키체인을 바꾸거나 읽으며 macOS 확인 창을 띄울 수 있습니다. 사용자가 요청한 때에만 실행합니다. 상태 확인(`pnpm signing:status`)과 `pnpm test:signing` 은 키체인을 바꾸지 않습니다.
- 개인 키 백업은 저장소 밖 `~/.ssh/motolies-apps/` 에 보관합니다. 이 폴더와, 도구가 새 백업을 만드는 `signing/` 의 내용은 열거나 출력하지 않고 Git 에 넣지 않습니다. 저장소 안에 백업 사본을 두지 않습니다. 공개 지문 `packaging/signing-identity.json` 만 커밋합니다.

# 인앱 업데이트

- 받은 번들의 검증 4규칙(앱 하나만 든 묶음, 고정 인증서 서명과 앱 ID, leaf 인증서의 SHA-256, 버전)을 **하나도 빼지 않습니다.** 준비할 때와 적용하기 직전에 모두 확인하고, 통과하기 전에는 설치된 번들을 건드리지 않습니다. 코드는 `crates/mpdf-update/src/bundle.rs`에 있습니다.
- 설치된 번들은 **앱이 끝나거나 다시 시작하기 직전에만** 바꿉니다. 돌고 있는 앱의 번들을 바꾸거나 옛 번들을 지우면 열기 창을 띄울 때 앱이 죽습니다. 옛 번들이 든 폴더(`.app-update-<번들 이름>-*`)는 적용한 실행에서 지우지 않고 다음 실행이 시작할 때 지웁니다.
- `MPDF_BUILD_UPDATER=1` 은 릴리스 스크립트만 줍니다. 예외는 개발 프로필로 하는 리허설뿐입니다. 배포 프로필이 `MPDF_UPDATER_ENDPOINT` 를 읽게 만들지 않습니다.
- Tauri 업데이터 플러그인과 업데이트 전용 키를 들이지 않습니다. 신뢰는 통일 인증서의 코드 서명 하나로 확인합니다.
- 업데이트를 위한 재시작은 창 닫기와 같은 저장 확인을 거친 뒤에만 합니다.

상세는 [패키징 9절](agent-docs/패키징.md#9-인앱-업데이트)을 따릅니다.

# 빌드 산출물

- 빌드·검사 산출물은 **작업 중인 checkout 의 `target/` 안에만** 둡니다. 임시 `CARGO_TARGET_DIR` 는 `<현재 checkout>/target/tmp/<이름>` 으로 지정합니다. 세션 scratchpad·`/tmp`·메인 checkout 의 `target/` 에 만들지 않습니다.
- 검사 로그·QA 앱 같은 임시 파일도 `target/tmp/` 아래에 둡니다. `target/` 바로 아래에 새 이름을 만들지 않습니다.
- `target/` 을 손으로 지우거나 `cargo clean` 을 실행하지 않습니다. `target/runtime/` 에 개발 앱의 데이터(최근 파일, 책갈피, 저장하지 않은 주석의 저널 등)가 있습니다. 정리는 `pnpm artifacts:clean` 으로만 합니다.
- `target/shared/` 와 `target/runtime/` 의 앱 데이터는 어떤 정리에서도 지우지 않습니다. 다른 워크트리의 `target/`·`node_modules/` 와 저장소 밖 캐시(`~/.cargo`, pnpm store)도 건드리지 않습니다.
- 워크트리를 끝내면 `git worktree remove` 가 그 워크트리의 `target/`·`node_modules/` 를 함께 지웁니다. 제거한 뒤 메인에서 `pnpm artifacts:clean` 을 실행해 남은 폴더와 오래된 테스트 찌꺼기를 정리합니다.
- 워크트리를 남겨 두고 쉬게 할 때는 그 워크트리에서 `pnpm artifacts:clean --all` 을 실행합니다. 지울 목록은 `--dry-run` 을 붙여 먼저 봅니다. `--all` 은 워크스페이스 밖 실험 프로젝트의 빌드 결과(`spikes/*/target`)도 같은 사용 중 판정으로 지웁니다.
- `pnpm release:macos`·`pnpm release` 는 성공하면 그 checkout 의 `target/` 을 전체 정리합니다. 남기려면 `--keep-artifacts` 를 붙입니다.
- 정리 도구가 사용 중이라 건너뛴 항목은 강제로 지우지 않습니다. `pnpm artifacts:status` 로 확인하고 보고합니다.
- 내려받은 PDFium(`src-tauri/libs/`)은 빌드 산출물이 아닙니다. 정리 대상이 아니며, 없으면 `scripts/fetch-pdfium.sh` 로 다시 받습니다.

상세는 [빌드·테스트 8절](agent-docs/빌드-테스트.md#8-빌드-산출물-관리)을 따릅니다.
