//! macOS 앱 메뉴입니다. Tauri 기본 메뉴를 그대로 쓰되 몇 항목만 바꿉니다.
//!
//! 창 동작(Rust 가 직접 처리):
//! - Quit(Cmd+Q): 기본 항목은 `NSApp terminate:` 를 불러 창 닫기 요청(`CloseRequested`)을 거치지 않고
//!   바로 끝나므로, 프런트의 닫기 처리기(M1 읽던 위치 저장, M2 저장 확인)가 불리지 않습니다. 같은
//!   단축키의 사용자 항목으로 바꿔 모든 창을 닫기 요청으로 차례로 닫고(`windows::quit`), 마지막 창이 닫히면
//!   Tauri 가 앱을 끝내게 합니다.
//! - Window > Close Window: 기본 항목도 Cmd+W 를 쓰므로 File 의 "탭 닫기"와 겹치지 않게 Shift+Cmd+W 로
//!   옮기고 가장 최근에 쓴 창의 닫기 요청으로 처리합니다.
//! - Window > "새 창"(Cmd+N): 창 메뉴 맨 위에 넣습니다.
//!
//! 메뉴 명령(가장 최근에 쓴 창 하나에 [`MENU_COMMAND_EVENT`] 전달): [`COMMANDS`] 표 한 곳에서 정합니다.
//! - 앱 메뉴: "정보" 아래에 "업데이트 확인…"(단축키 없음)과 "설정…"(Cmd+,)을 넣습니다.
//! - File: "탭 닫기"(Cmd+W, 기본 Close Window 자리), "저장"(Cmd+S), "다른 이름으로 저장…"(Shift+Cmd+S)
//! - Edit: 기본 Undo/Redo 자리를 "실행 취소"(Cmd+Z)·"다시 실행"(Shift+Cmd+Z)으로 바꿉니다. 메뉴는 포커스를
//!   알 수 없으므로 항상 `undo`·`redo` 명령을 보내고, 입력란에 포커스가 있으면 프런트가
//!   `document.execCommand('undo'|'redo')` 로 웹뷰 기본 실행 취소를 대신 실행합니다(WKWebView 에서
//!   input·textarea·contenteditable 모두 동작함을 확인). 잘라내기·복사·붙여넣기·모두 선택은 기본 항목
//!   그대로입니다.
//! - View: 기본 전체 화면 항목 자리를 "전체 화면으로 읽기"(Ctrl+Cmd+F)로 바꿉니다. 창 전체 화면과 집중
//!   모드를 함께 켜고 끄는 일은 프런트가 맡습니다(`reading-fullscreen` 명령). 체크 표시 항목은 두지 않습니다.
//!   보기 방식 묶음과 전체 화면 항목 사이에 "여백 잘라 보기"(Cmd+K)를 구분선으로 따로 두고, 켜짐 표시는
//!   프런트 도구 줄 단추가 맡습니다(`crop-margins` 명령).
//!
//! - Window: "새 창" 아래에 "탭을 새 창으로 분리"와 "모든 창 합치기"(단축키 없음)를 넣고 구분선으로 나눕니다.
//!
//! 한국어 이름: 모든 하위 메뉴 제목과 항목 이름을 한국어로 바꿉니다([`localized_item`],
//! [`localized_title`]). 기본 항목은 실행 중인 프로세스 이름을 쓰므로 번들이 아닌 개발 실행에서는 "mpdf" 가
//! 되는데, 앱 이름이 들어가는 항목은 설정의 productName(`package_info().name`)으로 만듭니다.
//! macOS 가 스스로 붙이는 항목(받아쓰기·이모티콘, 전체 화면 제목 갱신, 서비스 하위 항목 등)은 앱의
//! 현지화를 따르므로 `src-tauri/Info.plist` 에서 한국어(`ko`)를 선언합니다.
//!
//! Dock 메뉴의 "종료"와 로그아웃·시스템 종료는 여전히 `terminate:` 로 가므로 닫기 처리기를 거치지
//! 않습니다. 바꿀 항목을 찾지 못하면 기록만 남기고 그 항목은 기본 동작을 씁니다.

use tauri::menu::{
    Menu, MenuEvent, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID,
};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::windows::{self, WindowRegistry};

/// 메뉴 명령을 프런트로 보낼 때 쓰는 이벤트 이름입니다. `src/ipc/tauri.ts` 와 같아야 합니다.
pub const MENU_COMMAND_EVENT: &str = "mpdf://menu-command";

/// 창 동작 항목의 메뉴 id 입니다.
const QUIT_ID: &str = "mpdf-quit";
const CLOSE_WINDOW_ID: &str = "mpdf-close-window";
const NEW_WINDOW_ID: &str = "mpdf-new-window";

/// 새 창 항목의 단축키입니다.
const NEW_WINDOW_ACCELERATOR: &str = "CmdOrCtrl+N";

/// 메뉴 명령 항목의 메뉴 id 접두어입니다. 뒤에 명령 값이 붙습니다.
const COMMAND_ID_PREFIX: &str = "mpdf-command:";

/// 프런트로 보내는 메뉴 명령 표의 한 줄입니다.
struct CommandEntry {
    /// 프런트 `MenuCommand` 값입니다(`src/ipc/types.ts`).
    command: &'static str,
    /// 메뉴에 보일 이름입니다.
    label: &'static str,
    /// 단축키(Tauri 가속기 표기)입니다. 단축키 없는 명령이면 `None` 입니다.
    accelerator: Option<&'static str>,
    /// 메뉴에서 놓을 자리입니다.
    slot: Slot,
    /// 항목 앞뒤에 넣을 구분선입니다(묶음의 시작·끝).
    separator: Separator,
}

/// 명령 항목을 놓을 하위 메뉴입니다.
#[derive(Clone, Copy)]
enum Target {
    /// 앱 하위 메뉴(첫 하위 메뉴, 제목이 앱 이름)입니다.
    App,
    /// 기본 영어 제목이 이것인 하위 메뉴입니다(한국어 이름은 모든 배치가 끝난 뒤 붙입니다).
    Titled(&'static str),
}

/// 명령 항목을 놓을 자리입니다. `item` 은 기본 항목의 영어 이름 접두어입니다.
/// 같은 자리를 가리키는 줄은 표 순서대로 놓입니다. 단 `After` 는 늘 기준 항목 바로 뒤에 넣으므로 뒤에 온
/// 줄이 위에 놓입니다.
enum Slot {
    /// 기본 항목을 같은 자리에서 바꿉니다.
    Replace { submenu: Target, item: &'static str },
    /// 하위 메뉴 끝에 붙입니다.
    Append { submenu: Target },
    /// 기본 항목 바로 앞에 넣습니다.
    Before { submenu: Target, item: &'static str },
    /// 기본 항목 바로 뒤에 넣습니다.
    After { submenu: Target, item: &'static str },
}

impl Slot {
    /// 놓을 하위 메뉴입니다.
    fn target(&self) -> Target {
        match *self {
            Slot::Replace { submenu, .. }
            | Slot::Append { submenu }
            | Slot::Before { submenu, .. }
            | Slot::After { submenu, .. } => submenu,
        }
    }
}

/// 항목 앞뒤에 넣을 구분선입니다. 교체(`Slot::Replace`)에는 쓰지 않습니다.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Separator {
    None,
    /// 항목 앞에 구분선을 넣습니다(새 묶음의 시작).
    Before,
    /// 항목 뒤에 구분선을 넣습니다(묶음의 끝).
    After,
}

/// 보기 메뉴의 기준 항목(기본 전체 화면 항목)입니다. 새 항목을 그 앞에 넣고, 이 항목은 표의 맨 끝에서
/// "전체 화면으로 읽기"로 바꿔 보기 메뉴 맨 아래에 남게 합니다. 바꾼 뒤에는 기본 항목이 없어 기준점으로
/// 찾을 수 없으므로, 이 항목을 기준으로 삼는 줄은 바꾸는 줄보다 앞에 둡니다.
const FULL_SCREEN: &str = "Toggle Full Screen";

/// 메뉴 명령 표입니다. 새 명령은 여기에 줄을 더하고 프런트 `MenuCommand` 에 같은 값을 더하면 됩니다.
/// 단축키는 프런트 화면 단축키(Mod+O·F·D·0·9·=·-·R·L·[·], Mod+Shift+P·[·], Mod+Alt+G·S)와 macOS 기본
/// 단축키(Cmd+H·M·Q)를 피해 정했습니다(`command_table_avoids_taken_shortcuts` 시험). 프런트의 Mod+W·K 는
/// 메뉴와 같은 명령(탭 닫기·여백 잘라 보기)을 부르므로 메뉴가 같은 단축키를 씁니다. 기본 전체 화면
/// 단축키(Ctrl+Cmd+F)는 그 항목을 바꾼 "전체 화면으로 읽기"가 이어 씁니다.
const COMMANDS: &[CommandEntry] = &[
    CommandEntry {
        command: "settings",
        label: "설정…",
        accelerator: Some("CmdOrCtrl+Comma"),
        slot: Slot::After {
            submenu: Target::App,
            item: "About",
        },
        separator: Separator::Before,
    },
    // "설정…"보다 뒤에 두어 "정보" 바로 아래, 설정 앞의 구분선 위에 놓이게 합니다(`Slot` 설명).
    CommandEntry {
        command: "check-update",
        label: "업데이트 확인…",
        accelerator: None,
        slot: Slot::After {
            submenu: Target::App,
            item: "About",
        },
        separator: Separator::None,
    },
    CommandEntry {
        command: "close-tab",
        label: "탭 닫기",
        accelerator: Some("CmdOrCtrl+W"),
        slot: Slot::Replace {
            submenu: Target::Titled("File"),
            item: "Close Window",
        },
        separator: Separator::None,
    },
    CommandEntry {
        command: "scan",
        label: "북스캔 작업…",
        accelerator: None,
        slot: Slot::Append {
            submenu: Target::Titled("File"),
        },
        separator: Separator::None,
    },
    CommandEntry {
        command: "save",
        label: "저장",
        accelerator: Some("CmdOrCtrl+S"),
        slot: Slot::Append {
            submenu: Target::Titled("File"),
        },
        separator: Separator::None,
    },
    CommandEntry {
        command: "save-as",
        label: "다른 이름으로 저장…",
        accelerator: Some("CmdOrCtrl+Shift+S"),
        slot: Slot::Append {
            submenu: Target::Titled("File"),
        },
        separator: Separator::None,
    },
    CommandEntry {
        command: "print",
        label: "인쇄…",
        accelerator: Some("CmdOrCtrl+P"),
        slot: Slot::Append {
            submenu: Target::Titled("File"),
        },
        separator: Separator::Before,
    },
    CommandEntry {
        command: "undo",
        label: "실행 취소",
        accelerator: Some("CmdOrCtrl+Z"),
        slot: Slot::Replace {
            submenu: Target::Titled("Edit"),
            item: "Undo",
        },
        separator: Separator::None,
    },
    CommandEntry {
        command: "redo",
        label: "다시 실행",
        accelerator: Some("CmdOrCtrl+Shift+Z"),
        slot: Slot::Replace {
            submenu: Target::Titled("Edit"),
            item: "Redo",
        },
        separator: Separator::None,
    },
    CommandEntry {
        command: "overview",
        label: "쪽 개요",
        accelerator: Some("CmdOrCtrl+Shift+O"),
        slot: Slot::Before {
            submenu: Target::Titled("View"),
            item: FULL_SCREEN,
        },
        separator: Separator::None,
    },
    CommandEntry {
        command: "focus-mode",
        label: "집중 모드",
        accelerator: Some("CmdOrCtrl+Shift+F"),
        slot: Slot::Before {
            submenu: Target::Titled("View"),
            item: FULL_SCREEN,
        },
        separator: Separator::After,
    },
    CommandEntry {
        command: "layout-continuous",
        label: "연속 보기",
        accelerator: Some("CmdOrCtrl+1"),
        slot: Slot::Before {
            submenu: Target::Titled("View"),
            item: FULL_SCREEN,
        },
        separator: Separator::None,
    },
    CommandEntry {
        command: "layout-single",
        label: "한 쪽씩 보기",
        accelerator: Some("CmdOrCtrl+2"),
        slot: Slot::Before {
            submenu: Target::Titled("View"),
            item: FULL_SCREEN,
        },
        separator: Separator::None,
    },
    CommandEntry {
        command: "layout-spread",
        label: "두 쪽 펼쳐 보기",
        accelerator: Some("CmdOrCtrl+3"),
        slot: Slot::Before {
            submenu: Target::Titled("View"),
            item: FULL_SCREEN,
        },
        separator: Separator::After,
    },
    // 보기 방식 묶음 뒤의 구분선(`layout-spread`)에 이어 놓고, 뒤에 구분선을 하나 더 넣어 전체 화면
    // 항목과 나눕니다(앞에도 넣으면 구분선이 두 줄이 됩니다).
    CommandEntry {
        command: "crop-margins",
        label: "여백 잘라 보기",
        accelerator: Some("CmdOrCtrl+K"),
        slot: Slot::Before {
            submenu: Target::Titled("View"),
            item: FULL_SCREEN,
        },
        separator: Separator::After,
    },
    // "새 창"은 명령이 아니라 `build` 가 이 묶음 위에 넣습니다.
    CommandEntry {
        command: "detach-tab",
        label: "탭을 새 창으로 분리",
        accelerator: None,
        slot: Slot::Before {
            submenu: Target::Titled("Window"),
            item: "Minimize",
        },
        separator: Separator::None,
    },
    CommandEntry {
        command: "merge-windows",
        label: "모든 창 합치기",
        accelerator: None,
        slot: Slot::Before {
            submenu: Target::Titled("Window"),
            item: "Minimize",
        },
        separator: Separator::After,
    },
    // 기준 항목을 바꾸므로 맨 끝에 둡니다(`FULL_SCREEN` 설명).
    CommandEntry {
        command: "reading-fullscreen",
        label: "전체 화면으로 읽기",
        accelerator: Some("CmdOrCtrl+Ctrl+F"),
        slot: Slot::Replace {
            submenu: Target::Titled("View"),
            item: FULL_SCREEN,
        },
        separator: Separator::None,
    },
];

/// 기본 메뉴를 만들고 창 동작·메뉴 명령 항목을 바꿉니다. 바꾸지 못한 항목은 기록하고 기본 동작을 씁니다.
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    let submenus: Vec<Submenu<R>> = menu
        .items()?
        .iter()
        .filter_map(MenuItemKind::as_submenu)
        .cloned()
        .collect();

    // 앱 하위 메뉴는 첫 하위 메뉴입니다.
    let app_name = app.package_info().name.clone();
    let app_menu = submenus
        .first()
        .ok_or_else(|| "앱 하위 메뉴가 없습니다".to_owned());
    report(
        "Quit",
        app_menu.and_then(|submenu| {
            replace_item(submenu, "Quit", |_| {
                let text = quit_label(&app_name);
                MenuItem::with_id(app, QUIT_ID, text, true, Some("CmdOrCtrl+Q"))
            })
        }),
    );

    for entry in COMMANDS {
        report(entry.command, place_command(app, &submenus, entry));
    }

    let window = find_submenu(&submenus, |submenu| submenu.id() == WINDOW_SUBMENU_ID);
    report(
        NEW_WINDOW_LABEL,
        window.clone().and_then(|submenu| {
            let item = MenuItem::with_id(
                app,
                NEW_WINDOW_ID,
                NEW_WINDOW_LABEL,
                true,
                Some(NEW_WINDOW_ACCELERATOR),
            )
            .map_err(|error| error.to_string())?;
            submenu.insert(&item, 0).map_err(|error| error.to_string())
        }),
    );
    report(
        "Window > Close Window",
        window.and_then(|submenu| {
            replace_item(submenu, "Close Window", |_| {
                MenuItem::with_id(
                    app,
                    CLOSE_WINDOW_ID,
                    CLOSE_WINDOW_LABEL,
                    true,
                    Some("CmdOrCtrl+Shift+W"),
                )
            })
        }),
    );

    // 위 단계는 기본 영어 이름으로 하위 메뉴·항목을 찾으므로 한국어 이름은 마지막에 붙입니다.
    for submenu in &submenus {
        report("한국어 이름", localize_submenu(submenu, &app_name));
    }

    Ok(menu)
}

/// 바꿔 넣은 끝내기 항목의 이름입니다.
fn quit_label(app_name: &str) -> String {
    format!("{app_name} 종료")
}

/// 바꿔 넣은 창 닫기 항목의 이름입니다.
const CLOSE_WINDOW_LABEL: &str = "윈도우 닫기";

/// 새 창 항목의 이름입니다.
const NEW_WINDOW_LABEL: &str = "새 창";

/// 메뉴 이벤트를 처리합니다.
/// 창 동작은 여기서 처리하고, 표에 있는 명령은 가장 최근에 쓴 창의 프런트로 보냅니다.
pub fn handle_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    let id = event.id().0.as_str();
    if id != QUIT_ID
        && id != NEW_WINDOW_ID
        && let Some(w) = app
            .get_webview_window("scan")
            .filter(|w| w.is_focused().unwrap_or(false))
    {
        if id == CLOSE_WINDOW_ID || command_for(id) == Some("close-tab") {
            let _ = w.close();
        } else if let Some(cmd) = command_for(id) {
            let _ = app.emit_to("scan", MENU_COMMAND_EVENT, cmd);
        }
        return;
    }
    match id {
        QUIT_ID => windows::quit(app),
        CLOSE_WINDOW_ID => windows::close_target(app),
        NEW_WINDOW_ID => windows::spawn_window(app),
        _ => {
            if let Some(command) = command_for(id) {
                send_command(app, command);
            }
        }
    }
}

/// 메뉴 명령을 가장 최근에 쓴 창 하나에만 보냅니다. 모든 창에 보내면 저장·탭 닫기가 창마다 실행됩니다.
fn send_command<R: Runtime>(app: &AppHandle<R>, command: &str) {
    let Some(label) = app.state::<WindowRegistry>().target() else {
        eprintln!("[mpdf] 메뉴 명령 '{command}' 을(를) 받을 창이 없습니다");
        return;
    };
    if let Err(error) = app.emit_to(label.as_str(), MENU_COMMAND_EVENT, command) {
        eprintln!("[mpdf] 메뉴 명령 '{command}' 을(를) 보내지 못했습니다: {error}");
    }
}

/// 명령 값으로 메뉴 id 를 만듭니다.
fn command_menu_id(command: &str) -> String {
    format!("{COMMAND_ID_PREFIX}{command}")
}

/// 메뉴 id 가 표에 있는 명령 항목이면 그 명령 값을 돌려줍니다.
fn command_for(id: &str) -> Option<&'static str> {
    let command = id.strip_prefix(COMMAND_ID_PREFIX)?;
    COMMANDS
        .iter()
        .find(|entry| entry.command == command)
        .map(|entry| entry.command)
}

/// 명령 항목을 표에 적힌 자리에 놓습니다.
fn place_command<R: Runtime>(
    app: &AppHandle<R>,
    submenus: &[Submenu<R>],
    entry: &CommandEntry,
) -> Result<(), String> {
    let make = || {
        MenuItem::with_id(
            app,
            command_menu_id(entry.command),
            entry.label,
            true,
            entry.accelerator,
        )
    };
    let target = match entry.slot.target() {
        Target::App => submenus
            .first()
            .ok_or_else(|| "앱 하위 메뉴가 없습니다".to_owned())?,
        Target::Titled(title) => {
            find_submenu(submenus, |candidate| submenu_text(candidate) == title)?
        }
    };
    let index = match entry.slot {
        Slot::Replace { item, .. } => return replace_item(target, item, |_| make()),
        Slot::Append { .. } => target.items().map_err(|error| error.to_string())?.len(),
        Slot::Before { item, .. } => find_item(target, item)?.0,
        Slot::After { item, .. } => find_item(target, item)?.0 + 1,
    };
    let item = make().map_err(|error| error.to_string())?;
    insert_with_separator(app, target, index, &item, entry.separator)
}

/// 항목을 `index` 자리에 넣고, 표에 적힌 대로 앞이나 뒤에 구분선을 넣습니다.
fn insert_with_separator<R: Runtime>(
    app: &AppHandle<R>,
    submenu: &Submenu<R>,
    index: usize,
    item: &MenuItem<R>,
    separator: Separator,
) -> Result<(), String> {
    let separator_item = || PredefinedMenuItem::separator(app);
    let result = match separator {
        Separator::None => submenu.insert(item, index),
        Separator::Before => separator_item()
            .and_then(|line| submenu.insert(&line, index))
            .and_then(|()| submenu.insert(item, index + 1)),
        Separator::After => submenu
            .insert(item, index)
            .and_then(|()| separator_item())
            .and_then(|line| submenu.insert(&line, index + 1)),
    };
    result.map_err(|error| error.to_string())
}

/// 하위 메뉴 제목과 그 안의 기본 항목 이름을 한국어로 바꿉니다. 표에 없는 이름(앱 하위 메뉴 제목 등)은
/// 그대로 둡니다.
fn localize_submenu<R: Runtime>(submenu: &Submenu<R>, app_name: &str) -> Result<(), String> {
    for item in submenu.items().map_err(|error| error.to_string())? {
        let Some(predefined) = item.as_predefined_menuitem() else {
            continue;
        };
        let text = strip_mnemonic(&predefined.text().map_err(|error| error.to_string())?);
        if let Some(localized) = localized_item(&text, app_name) {
            predefined
                .set_text(localized)
                .map_err(|error| error.to_string())?;
        }
    }
    if let Some(title) = localized_title(&submenu_text(submenu)) {
        submenu.set_text(title).map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// 기본 항목의 영어 이름에 맞는 한국어 이름입니다(macOS 한국어 메뉴의 관례를 따릅니다).
/// 교체에 실패해 남은 Quit·Undo·Redo·Close Window 도 한국어로 보이게 함께 둡니다.
fn localized_item(text: &str, app_name: &str) -> Option<String> {
    let fixed = match text {
        "Services" => "서비스",
        "Hide Others" => "기타 가리기",
        "Show All" => "모두 보기",
        "Undo" => "실행 취소",
        "Redo" => "다시 실행",
        "Cut" => "오려두기",
        "Copy" => "복사하기",
        "Paste" => "붙여넣기",
        "Select All" => "모두 선택",
        "Toggle Full Screen" => "전체 화면 시작",
        "Minimize" => "최소화",
        "Zoom" => "확대/축소",
        "Close Window" => CLOSE_WINDOW_LABEL,
        "Bring All to Front" => "모두 앞으로 가져오기",
        _ => "",
    };
    if !fixed.is_empty() {
        return Some(fixed.to_owned());
    }
    if text.starts_with("About ") {
        Some(format!("{app_name}에 관하여"))
    } else if text.starts_with("Hide ") {
        Some(format!("{app_name} 가리기"))
    } else if text.starts_with("Quit ") || text == "Quit" {
        Some(quit_label(app_name))
    } else {
        None
    }
}

/// 하위 메뉴 영어 제목에 맞는 한국어 제목입니다.
fn localized_title(title: &str) -> Option<&'static str> {
    match title {
        "File" => Some("파일"),
        "Edit" => Some("편집"),
        "View" => Some("보기"),
        "Window" => Some("윈도우"),
        "Help" => Some("도움말"),
        _ => None,
    }
}

/// 조건에 맞는 첫 하위 메뉴를 찾습니다.
fn find_submenu<R: Runtime>(
    submenus: &[Submenu<R>],
    matches: impl Fn(&Submenu<R>) -> bool,
) -> Result<&Submenu<R>, String> {
    submenus
        .iter()
        .find(|submenu| matches(submenu))
        .ok_or_else(|| "하위 메뉴를 찾지 못했습니다".to_owned())
}

/// 하위 메뉴 제목을 단축키 표시(`&`) 없이 반환합니다. 읽지 못하면 빈 문자열입니다.
fn submenu_text<R: Runtime>(submenu: &Submenu<R>) -> String {
    submenu
        .text()
        .map(|text| strip_mnemonic(&text))
        .unwrap_or_default()
}

/// 하위 메뉴에서 이름이 `prefix` 로 시작하는 마지막 기본 항목의 자리와 이름을 찾습니다.
fn find_item<R: Runtime>(submenu: &Submenu<R>, prefix: &str) -> Result<(usize, String), String> {
    let entries = submenu.items().map_err(|error| error.to_string())?;
    entries
        .iter()
        .enumerate()
        .rev()
        .find_map(|(index, item)| {
            let text = strip_mnemonic(&item.as_predefined_menuitem()?.text().ok()?);
            text.starts_with(prefix).then_some((index, text))
        })
        .ok_or_else(|| format!("'{prefix}' 항목을 찾지 못했습니다"))
}

/// 하위 메뉴에서 이름이 `prefix` 로 시작하는 마지막 기본 항목을 `make` 로 만든 항목으로 같은 자리에
/// 바꿉니다. `make` 에는 원래 항목의 이름을 넘깁니다.
fn replace_item<R: Runtime>(
    submenu: &Submenu<R>,
    prefix: &str,
    make: impl FnOnce(&str) -> tauri::Result<MenuItem<R>>,
) -> Result<(), String> {
    let (index, text) = find_item(submenu, prefix)?;
    let replacement = make(&text).map_err(|error| error.to_string())?;
    submenu
        .remove_at(index)
        .and_then(|_| submenu.insert(&replacement, index))
        .map_err(|error| error.to_string())
}

/// 메뉴 이름의 단축키 표시(`&`)를 지웁니다. `&&` 는 글자 `&` 하나로 남깁니다.
fn strip_mnemonic(text: &str) -> String {
    text.replace("&&", "\u{0}")
        .replace('&', "")
        .replace('\u{0}', "&")
}

/// 항목 교체 결과를 기록합니다. 실패하면 그 항목은 기본 동작을 쓴다는 사실을 남깁니다.
fn report(label: &str, result: Result<(), String>) {
    if let Err(message) = result {
        eprintln!("[mpdf] 메뉴 '{label}' 을(를) 바꾸지 못해 기본 동작을 씁니다: {message}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 기본 항목은 한국어로, 앱 이름이 들어가는 항목은 productName 으로 바꿉니다. 구분선·모르는 이름은 그대로입니다.
    #[test]
    fn localizes_default_items() {
        let item = |text: &str| localized_item(text, "mPDF");
        assert_eq!(item("About mpdf").as_deref(), Some("mPDF에 관하여"));
        assert_eq!(item("Hide mpdf").as_deref(), Some("mPDF 가리기"));
        assert_eq!(item("Hide Others").as_deref(), Some("기타 가리기"));
        assert_eq!(item("Quit mpdf").as_deref(), Some("mPDF 종료"));
        assert_eq!(item("Services").as_deref(), Some("서비스"));
        assert_eq!(item("Cut").as_deref(), Some("오려두기"));
        assert_eq!(item("Copy").as_deref(), Some("복사하기"));
        assert_eq!(item("Paste").as_deref(), Some("붙여넣기"));
        assert_eq!(item("Select All").as_deref(), Some("모두 선택"));
        assert_eq!(
            item("Toggle Full Screen").as_deref(),
            Some("전체 화면 시작")
        );
        assert_eq!(item("Minimize").as_deref(), Some("최소화"));
        assert_eq!(item("Zoom").as_deref(), Some("확대/축소"));
        assert_eq!(item(""), None);
        assert_eq!(item("Something New"), None);
    }

    /// 하위 메뉴 제목을 한국어로 바꾸고, 앱 하위 메뉴 제목(앱 이름)은 그대로 둡니다.
    #[test]
    fn localizes_submenu_titles() {
        assert_eq!(localized_title("File"), Some("파일"));
        assert_eq!(localized_title("Edit"), Some("편집"));
        assert_eq!(localized_title("View"), Some("보기"));
        assert_eq!(localized_title("Window"), Some("윈도우"));
        assert_eq!(localized_title("Help"), Some("도움말"));
        assert_eq!(localized_title("mPDF"), None);
    }

    /// 사용자 항목 이름은 모두 한국어입니다(로마자만으로 된 이름이 없습니다).
    #[test]
    fn custom_labels_are_korean() {
        let is_korean = |label: &str| label.chars().any(|c| ('가'..='힣').contains(&c));
        for entry in COMMANDS {
            assert!(
                is_korean(entry.label),
                "한국어가 아닌 이름: {}",
                entry.label
            );
        }
        assert!(is_korean(&quit_label("mPDF")));
        assert!(is_korean(CLOSE_WINDOW_LABEL));
        assert!(is_korean(NEW_WINDOW_LABEL));
    }

    /// 표가 계약한 단축키를 씁니다(File·Edit 의 macOS 관례).
    #[test]
    fn command_table_uses_expected_shortcuts() {
        let shortcut = |command: &str| {
            COMMANDS
                .iter()
                .find(|entry| entry.command == command)
                .and_then(|entry| entry.accelerator)
        };
        assert_eq!(shortcut("settings"), Some("CmdOrCtrl+Comma"));
        assert_eq!(shortcut("print"), Some("CmdOrCtrl+P"));
        assert_eq!(shortcut("overview"), Some("CmdOrCtrl+Shift+O"));
        assert_eq!(shortcut("focus-mode"), Some("CmdOrCtrl+Shift+F"));
        assert_eq!(shortcut("layout-continuous"), Some("CmdOrCtrl+1"));
        assert_eq!(shortcut("layout-single"), Some("CmdOrCtrl+2"));
        assert_eq!(shortcut("layout-spread"), Some("CmdOrCtrl+3"));
        assert_eq!(shortcut("crop-margins"), Some("CmdOrCtrl+K"));
        assert_eq!(shortcut("close-tab"), Some("CmdOrCtrl+W"));
        assert_eq!(shortcut("save"), Some("CmdOrCtrl+S"));
        assert_eq!(shortcut("save-as"), Some("CmdOrCtrl+Shift+S"));
        assert_eq!(shortcut("undo"), Some("CmdOrCtrl+Z"));
        assert_eq!(shortcut("redo"), Some("CmdOrCtrl+Shift+Z"));
        assert_eq!(shortcut("reading-fullscreen"), Some("CmdOrCtrl+Ctrl+F"));

        let without: Vec<_> = COMMANDS
            .iter()
            .filter(|entry| entry.accelerator.is_none())
            .map(|entry| entry.command)
            .collect();
        assert_eq!(
            without,
            ["check-update", "scan", "detach-tab", "merge-windows"]
        );

        let mut accelerators: Vec<_> = COMMANDS
            .iter()
            .filter_map(|entry| entry.accelerator)
            .collect();
        accelerators.sort_unstable();
        accelerators.dedup();
        assert_eq!(
            accelerators.len() + without.len(),
            COMMANDS.len(),
            "단축키가 겹칩니다"
        );
    }

    /// 표의 단축키는 프런트 화면 단축키·macOS 기본 단축키와 겹치지 않습니다(Mod+W·K 는 탭 닫기·여백 잘라
    /// 보기 명령과 같은 명령이라 예외). 기본 전체 화면 단축키(Ctrl+Cmd+F)는 그 항목을 바꾼 "전체 화면으로
    /// 읽기"가 씁니다.
    #[test]
    fn command_table_avoids_taken_shortcuts() {
        let taken = [
            "CmdOrCtrl+O",       // 열기(프런트)
            "CmdOrCtrl+F",       // 검색(프런트)
            "CmdOrCtrl+D",       // 책갈피(프런트)
            "CmdOrCtrl+0",       // 폭 맞춤(프런트)
            "CmdOrCtrl+9",       // 쪽 맞춤(프런트)
            "CmdOrCtrl+=",       // 확대(프런트)
            "CmdOrCtrl+-",       // 축소(프런트)
            "CmdOrCtrl+G",       // 쪽으로 이동(프런트)
            "CmdOrCtrl+[",       // 뒤로(프런트)
            "CmdOrCtrl+]",       // 앞으로(프런트)
            "CmdOrCtrl+R",       // 보기 회전 시계 방향(프런트)
            "CmdOrCtrl+L",       // 보기 회전 반시계 방향(프런트)
            "CmdOrCtrl+Alt+S",   // 사이드바(프런트)
            "CmdOrCtrl+Shift+P", // 보기 방식 전환(프런트)
            "CmdOrCtrl+Shift+[", // 이전 탭(프런트)
            "CmdOrCtrl+Shift+]", // 다음 탭(프런트)
            "CmdOrCtrl+Q",       // 끝내기(창 동작)
            "CmdOrCtrl+Shift+W", // 창 닫기(창 동작)
            "CmdOrCtrl+N",       // 새 창(창 동작)
            "CmdOrCtrl+H",       // 가리기(macOS)
            "CmdOrCtrl+Alt+H",   // 기타 가리기(macOS)
            "CmdOrCtrl+M",       // 최소화(macOS)
            "CmdOrCtrl+Shift+L", // 서비스 "Google로 검색"(macOS)
        ];
        for entry in COMMANDS {
            let Some(accelerator) = entry.accelerator else {
                continue;
            };
            assert!(
                !taken.contains(&accelerator),
                "{} 의 단축키 {accelerator} 가 다른 기능과 겹칩니다",
                entry.command
            );
        }
    }

    /// 표의 단축키는 모두 Tauri(muda)가 해석할 수 있는 표기입니다. 해석에 실패하면 Tauri 가 단축키를
    /// 조용히 버리므로(`MenuItem::with_id` 의 `.parse().ok()`) 여기서 막습니다.
    #[test]
    fn command_accelerators_parse() {
        for entry in COMMANDS {
            let Some(accelerator) = entry.accelerator else {
                continue;
            };
            assert!(
                accelerator
                    .parse::<muda::accelerator::Accelerator>()
                    .is_ok(),
                "{} 의 단축키 {accelerator} 를 해석할 수 없습니다",
                entry.command
            );
        }
        for fixed in ["CmdOrCtrl+Q", "CmdOrCtrl+Shift+W", NEW_WINDOW_ACCELERATOR] {
            assert!(fixed.parse::<muda::accelerator::Accelerator>().is_ok());
        }
    }

    /// 기본 전체 화면 항목은 "전체 화면으로 읽기"로 바꾸고, 그 항목을 기준점으로 쓰는 줄은 모두 바꾸는 줄보다
    /// 앞에 있습니다(바꾼 뒤에는 기본 항목을 찾을 수 없습니다).
    #[test]
    fn full_screen_anchor_is_replaced_last() {
        let anchors = |entry: &CommandEntry| match entry.slot {
            Slot::Before { item, .. } | Slot::After { item, .. } => item == FULL_SCREEN,
            _ => false,
        };
        let replaced = COMMANDS
            .iter()
            .position(
                |entry| matches!(entry.slot, Slot::Replace { item, .. } if item == FULL_SCREEN),
            )
            .expect("전체 화면 항목을 바꾸는 줄");
        assert_eq!(COMMANDS[replaced].command, "reading-fullscreen");
        assert!(COMMANDS[replaced + 1..].iter().all(|entry| !anchors(entry)));
        assert!(COMMANDS[..replaced].iter().any(anchors));
    }

    /// 시험용 하위 메뉴의 한 줄입니다.
    enum Row {
        /// 기본 항목(영어 이름)입니다. 기준점으로 찾을 수 있습니다.
        Default(&'static str),
        /// 표가 넣은 명령 항목(메뉴 이름)입니다. 기준점으로 찾지 않습니다.
        Command(&'static str),
        /// 구분선입니다.
        Line,
    }

    /// 이름이 `prefix` 로 시작하는 마지막 기본 항목의 자리입니다(`find_item` 과 같은 규칙).
    fn find_row(rows: &[Row], prefix: &str) -> usize {
        rows.iter()
            .rposition(|row| matches!(row, Row::Default(text) if text.starts_with(prefix)))
            .unwrap_or_else(|| panic!("'{prefix}' 항목을 찾지 못했습니다"))
    }

    /// 기본 항목이 `initial` 인 하위 메뉴(`belongs` 가 참인 자리)에 표의 줄을 `build` 와 같은 순서·규칙
    /// (`place_command`·`insert_with_separator`)으로 놓아 최종 모양을 돌려줍니다. 구분선은 "-" 입니다.
    fn simulate_submenu(
        belongs: impl Fn(Target) -> bool,
        initial: &[&'static str],
    ) -> Vec<&'static str> {
        let mut rows: Vec<Row> = initial.iter().copied().map(Row::Default).collect();
        for entry in COMMANDS {
            if !belongs(entry.slot.target()) {
                continue;
            }
            let index = match entry.slot {
                Slot::Replace { item, .. } => {
                    let index = find_row(&rows, item);
                    rows[index] = Row::Command(entry.label);
                    continue;
                }
                Slot::Append { .. } => rows.len(),
                Slot::Before { item, .. } => find_row(&rows, item),
                Slot::After { item, .. } => find_row(&rows, item) + 1,
            };
            match entry.separator {
                Separator::None => rows.insert(index, Row::Command(entry.label)),
                Separator::Before => {
                    rows.insert(index, Row::Line);
                    rows.insert(index + 1, Row::Command(entry.label));
                }
                Separator::After => {
                    rows.insert(index, Row::Command(entry.label));
                    rows.insert(index + 1, Row::Line);
                }
            }
        }
        rows.into_iter()
            .map(|row| match row {
                Row::Default(text) | Row::Command(text) => text,
                Row::Line => "-",
            })
            .collect()
    }

    /// 보기 메뉴는 쪽 개요·집중 모드, 보기 방식 묶음, 여백 잘라 보기, 전체 화면으로 읽기 순서이고 묶음 사이에
    /// 구분선이 한 줄씩만 있습니다. macOS 기본 보기 메뉴에는 전체 화면 항목 하나만 있습니다
    /// (Tauri `Menu::default`).
    #[test]
    fn view_menu_groups_items_with_single_separators() {
        assert_eq!(
            simulate_submenu(
                |target| matches!(target, Target::Titled("View")),
                &[FULL_SCREEN]
            ),
            [
                "쪽 개요",
                "집중 모드",
                "-",
                "연속 보기",
                "한 쪽씩 보기",
                "두 쪽 펼쳐 보기",
                "-",
                "여백 잘라 보기",
                "-",
                "전체 화면으로 읽기",
            ]
        );
    }

    /// 앱 메뉴는 정보·업데이트 확인, 설정, 기본 항목 순서이고 묶음 사이에 구분선이 한 줄씩만 있습니다.
    /// 시작 모양은 macOS 기본 앱 메뉴의 앞부분입니다(Tauri `Menu::default`).
    #[test]
    fn app_menu_puts_update_check_under_about() {
        assert_eq!(
            simulate_submenu(
                |target| matches!(target, Target::App),
                &["About mPDF", "-", "Services"]
            ),
            [
                "About mPDF",
                "업데이트 확인…",
                "-",
                "설정…",
                "-",
                "Services"
            ]
        );
    }

    /// 창 메뉴의 탭 명령은 기본 항목 위에 묶이고 구분선이 한 줄 있습니다("새 창"은 `build` 가 그 위에 넣습니다).
    /// 시작 모양은 macOS 기본 창 메뉴입니다(Tauri `Menu::default`).
    #[test]
    fn window_menu_groups_tab_commands_first() {
        assert_eq!(
            simulate_submenu(
                |target| matches!(target, Target::Titled("Window")),
                &["Minimize", "Zoom", "-", "Close Window"]
            ),
            [
                "탭을 새 창으로 분리",
                "모든 창 합치기",
                "-",
                "Minimize",
                "Zoom",
                "-",
                "Close Window"
            ]
        );
    }

    /// 교체 자리에는 구분선을 두지 않습니다(기존 묶음을 그대로 씁니다).
    #[test]
    fn replace_slots_have_no_separators() {
        for entry in COMMANDS {
            if matches!(entry.slot, Slot::Replace { .. }) {
                assert!(entry.separator == Separator::None, "{}", entry.command);
            }
        }
    }

    /// 단축키 표시는 지우고 글자 `&`(`&&`)는 남깁니다.
    #[test]
    fn strips_mnemonic_markers() {
        assert_eq!(strip_mnemonic("C&lose Window"), "Close Window");
        assert_eq!(strip_mnemonic("&Quit mPDF"), "Quit mPDF");
        assert_eq!(strip_mnemonic("Quit Foo && Bar"), "Quit Foo & Bar");
    }

    /// 명령 항목의 메뉴 id 는 명령 값으로 되돌아오고, 창 동작·모르는 id 는 명령이 아닙니다.
    #[test]
    fn menu_ids_map_back_to_commands() {
        for entry in COMMANDS {
            assert_eq!(
                command_for(&command_menu_id(entry.command)),
                Some(entry.command)
            );
        }
        assert_eq!(command_for("close-tab"), None);
        assert_eq!(command_for(&command_menu_id("unknown")), None);
        assert_eq!(command_for(QUIT_ID), None);
        assert_eq!(command_for(CLOSE_WINDOW_ID), None);
        assert_eq!(command_for(NEW_WINDOW_ID), None);
    }

    /// 표의 명령 값은 겹치지 않고, 모두 프런트 `MenuCommand` 타입에 있습니다.
    #[test]
    fn commands_are_unique_and_known_to_frontend() {
        let mut seen = std::collections::HashSet::new();
        for entry in COMMANDS {
            assert!(seen.insert(entry.command), "겹치는 명령: {}", entry.command);
        }

        let types =
            std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../src/ipc/types.ts"))
                .expect("src/ipc/types.ts");
        let declaration = types
            .split("export type MenuCommand =")
            .nth(1)
            .and_then(|rest| rest.split(';').next())
            .expect("MenuCommand 선언");
        let frontend: Vec<&str> = declaration.split('\'').skip(1).step_by(2).collect();
        for entry in COMMANDS {
            assert!(
                frontend.contains(&entry.command),
                "프런트 MenuCommand 에 없는 명령: {} (프런트: {frontend:?})",
                entry.command
            );
        }
    }
}
