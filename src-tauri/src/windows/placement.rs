//! 화면 좌표로 창을 찾고 새 창을 놓을 자리를 정합니다. 탭을 끌어 놓은 자리(`window_at`, 새 창의 `x`·`y`)에 씁니다.
//! 끌기가 끝난 순간의 포인터 위치와 단추 상태(`pointer_state`)도 여기서 읽습니다.
//!
//! 좌표는 모두 화면 논리 픽셀이고 주 모니터의 왼쪽 위가 원점이라, 보조 모니터에서는 음수일 수 있습니다. Tauri 는
//! 창·모니터 위치를 각자의 배율을 곱한 값으로 주므로 그 창·모니터의 배율로 되돌려 하나의 좌표계로 맞춥니다.

use serde::Serialize;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, Runtime, WebviewWindow};

use super::WindowRegistry;

/// 논리 픽셀 사각형입니다.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct ScreenRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl ScreenRect {
    /// 배율이 곱해진 위치·크기를 논리 픽셀로 되돌립니다.
    fn from_physical(position: PhysicalPosition<i32>, size: PhysicalSize<u32>, scale: f64) -> Self {
        let (position, size) = (
            position.to_logical::<f64>(scale),
            size.to_logical::<f64>(scale),
        );
        Self {
            x: position.x,
            y: position.y,
            width: size.width,
            height: size.height,
        }
    }

    /// 점이 안에 있는지 확인합니다. 왼쪽·위 변은 포함하고 오른쪽·아래 변은 뺍니다(맞닿은 두 창이 겹치지 않음).
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }

    /// 두 사각형이 겹치는 넓이입니다. 겹치지 않으면 0 입니다.
    fn overlap(&self, other: &Self) -> f64 {
        let width = (self.x + self.width).min(other.x + other.width) - self.x.max(other.x);
        let height = (self.y + self.height).min(other.y + other.height) - self.y.max(other.y);
        width.max(0.0) * height.max(0.0)
    }
}

/// `window_at` 이 찾은 창입니다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WindowHit {
    label: String,
    /// 부른 창인지 여부입니다.
    current: bool,
}

/// 논리 픽셀 점(또는 거리)입니다.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
struct Point {
    x: f64,
    y: f64,
}

/// `pointer_state` 가 읽은 포인터입니다. `x`·`y` 는 `window_at` 과 같은 좌표계(논리 픽셀, 왼쪽 위 원점)입니다.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct PointerState {
    /// 마우스 단추가 하나라도 눌려 있는지 여부입니다.
    pressed: bool,
    x: f64,
    y: f64,
    /// 부른 창의 웹뷰(내용 영역) 왼쪽 위에서 잰 위치입니다. 창 밖이면 음수이거나 창 크기를 넘습니다.
    local: Point,
    /// 부른 창의 바깥 왼쪽 위에서 웹뷰 왼쪽 위까지의 거리입니다. macOS 에서 `y` 가 제목 막대 높이입니다.
    inset: Point,
}

#[cfg(any(target_os = "macos", test))]
impl PointerState {
    /// 화면의 포인터 위치와 부른 창의 바깥 왼쪽 위(`outer`, 같은 좌표계), 웹뷰까지의 거리로 창 기준 값을 계산합니다.
    fn new(pressed: bool, (x, y): (f64, f64), outer: (f64, f64), inset: Point) -> Self {
        Self {
            pressed,
            x,
            y,
            local: Point {
                x: x - outer.0 - inset.x,
                y: y - outer.1 - inset.y,
            },
            inset,
        }
    }
}

/// 창 바깥 왼쪽 위에서 제목 막대에 가리지 않는 영역(`layout`)의 왼쪽 위까지의 거리입니다. `layout` 은 AppKit 의 창
/// 좌표(창의 왼쪽 아래가 원점, 위로 증가)이고 `height` 는 창 바깥 높이입니다.
#[cfg(any(target_os = "macos", test))]
fn layout_inset(height: f64, layout: &ScreenRect) -> Point {
    Point {
        x: layout.x,
        y: height - (layout.y + layout.height),
    }
}

/// 점을 포함하는 첫 창입니다. `windows` 는 최근 사용 순이라 겹치면 최근에 쓴 창이 나옵니다.
fn hit(windows: &[(String, ScreenRect)], x: f64, y: f64) -> Option<&str> {
    windows
        .iter()
        .find(|(_, rect)| rect.contains(x, y))
        .map(|(label, _)| label.as_str())
}

/// 새 창(`width`×`height`)을 놓을 자리를 화면 안으로 다듬습니다. `areas` 는 모니터마다 메뉴 막대·Dock 을 뺀 영역입니다.
///
/// 어느 모니터와도 겹치지 않으면 `None` 입니다. 겹치면 가장 많이 겹친 모니터에서 제목 막대가 위로 나가지 않게만
/// 내립니다(메뉴 막대에 가리면 창을 잡아 옮길 수 없음). 모니터를 읽지 못했으면 그대로 둡니다.
fn fit(
    (x, y): (f64, f64),
    (width, height): (f64, f64),
    areas: &[ScreenRect],
) -> Option<(f64, f64)> {
    if areas.is_empty() {
        return Some((x, y));
    }
    let window = ScreenRect {
        x,
        y,
        width,
        height,
    };
    areas
        .iter()
        .map(|area| (area, window.overlap(area)))
        .filter(|(_, overlap)| *overlap > 0.0)
        .max_by(|(_, a), (_, b)| a.total_cmp(b))
        .map(|(area, _)| (x, y.max(area.y)))
}

/// 화면의 한 점에 있는 창을 찾습니다. 최소화한 창, 보이지 않는 창, 다른 Space 에 있는 창은 뺍니다.
///
/// 다른 앱의 창이 그 위를 덮고 있는지는 보지 않습니다. 창의 상태를 메인 스레드에서 읽어 오므로 메인 스레드에서는
/// 부르지 않습니다.
pub fn window_at<R: Runtime>(caller: &WebviewWindow<R>, x: f64, y: f64) -> Option<WindowHit> {
    let windows: Vec<(String, ScreenRect)> = caller
        .state::<WindowRegistry>()
        .labels()
        .into_iter()
        .filter_map(|label| {
            let rect = visible_rect(&caller.get_webview_window(&label)?)?;
            Some((label, rect))
        })
        .collect();
    let label = hit(&windows, x, y)?.to_owned();
    let current = label == caller.label();
    Some(WindowHit { label, current })
}

/// 지금 화면에 보이는 창의 바깥 사각형입니다. 보이지 않거나 읽지 못하면 `None` 입니다.
fn visible_rect<R: Runtime>(window: &WebviewWindow<R>) -> Option<ScreenRect> {
    if window.is_minimized().ok()? || !window.is_visible().ok()? || !on_active_space(window) {
        return None;
    }
    Some(ScreenRect::from_physical(
        window.outer_position().ok()?,
        window.outer_size().ok()?,
        window.scale_factor().ok()?,
    ))
}

/// 창이 지금 보이는 Space 에 있는지 확인합니다. AppKit 은 다른 Space 의 창도 "보이는 창"으로 답하므로, 거르지 않으면
/// 다른 Space 의 전체 화면 창이 모니터 전체를 차지한 것으로 잡힙니다. 확인하지 못하면 있는 것으로 봅니다.
#[cfg(target_os = "macos")]
fn on_active_space<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    use objc2_app_kit::NSWindow;

    let target = window.clone();
    on_main_thread(window, move || {
        target.ns_window().is_ok_and(|ns_window| {
            // SAFETY: Tauri 가 방금 돌려준 살아 있는 창의 NSWindow 포인터이며 메인 스레드에서만 씁니다.
            unsafe { &*(ns_window as *const NSWindow) }.isOnActiveSpace()
        })
    })
    .unwrap_or(true)
}

/// macOS 밖에는 Space 가 없습니다.
#[cfg(not(target_os = "macos"))]
fn on_active_space<R: Runtime>(_window: &WebviewWindow<R>) -> bool {
    true
}

/// 포인터의 지금 위치와 단추 상태, 부른 창의 자리를 메인 스레드에서 한 번에 읽습니다. 확인하지 못하면 `None` 입니다.
///
/// 웹뷰의 `dragend` 는 포인터가 아니라 끌기 그림의 자리를 알려 주고 제목 막대 높이도 알 수 없어 여기서 읽습니다. 끌기를 Esc 로 취소한
/// 순간에는 단추가 아직 눌려 있어 놓은 것과 구분할 수 있습니다. AppKit 을 메인 스레드에서 부르므로 메인 스레드에서는
/// 부르지 않습니다.
#[cfg(target_os = "macos")]
pub fn pointer_state<R: Runtime>(window: &WebviewWindow<R>) -> Option<PointerState> {
    use objc2_app_kit::{NSEvent, NSWindow};
    use objc2_core_graphics::{CGDisplayPixelsHigh, CGMainDisplayID};

    let target = window.clone();
    on_main_thread(window, move || {
        let location = NSEvent::mouseLocation();
        // tao 가 창 위치를 뒤집을 때 쓰는 값과 같은 높이라야 `window_at` 의 창 사각형과 맞습니다.
        let main_height = CGDisplayPixelsHigh(CGMainDisplayID()) as f64;
        let ns_window = target.ns_window().ok()?;
        // SAFETY: Tauri 가 방금 돌려준 살아 있는 창의 NSWindow 포인터이며 메인 스레드에서만 씁니다.
        let ns_window = unsafe { &*(ns_window as *const NSWindow) };
        let frame = ns_window.frame();
        // Tauri 의 기본 제목 막대 방식은 내용 영역을 제목 막대 밑까지 넓혀(`FullSizeContentView`) `inner_position` 과
        // `inner_size` 가 창 바깥과 같아집니다. 가리지 않는 영역은 `contentLayoutRect` 만 알려 줍니다.
        let layout = ns_window.contentLayoutRect();
        let layout = ScreenRect {
            x: layout.origin.x,
            y: layout.origin.y,
            width: layout.size.width,
            height: layout.size.height,
        };
        let top = frame.origin.y + frame.size.height;
        Some(PointerState::new(
            NSEvent::pressedMouseButtons() != 0,
            from_cocoa((location.x, location.y), main_height),
            from_cocoa((frame.origin.x, top), main_height),
            layout_inset(frame.size.height, &layout),
        ))
    })
    .flatten()
}

/// 탭 끌기는 macOS 에서만 켜므로 다른 플랫폼에는 구현이 없습니다.
#[cfg(not(target_os = "macos"))]
pub fn pointer_state<R: Runtime>(_window: &WebviewWindow<R>) -> Option<PointerState> {
    None
}

/// Cocoa 화면 좌표(주 모니터의 왼쪽 아래가 원점, 위로 증가)를 왼쪽 위 원점 좌표로 뒤집습니다. 어느 모니터의 점이든
/// 주 모니터의 높이를 씁니다.
#[cfg(any(target_os = "macos", test))]
fn from_cocoa((x, y_up): (f64, f64), main_height: f64) -> (f64, f64) {
    (x, main_height - y_up)
}

/// 메인 스레드에서 `job` 을 실행하고 결과를 기다립니다. 실행하지 못하면 `None` 입니다.
#[cfg(target_os = "macos")]
fn on_main_thread<R: Runtime, T: Send + 'static>(
    window: &WebviewWindow<R>,
    job: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    window
        .run_on_main_thread(move || {
            let _ = tx.send(job());
        })
        .ok()?;
    rx.recv().ok()
}

/// 새 창을 놓을 자리를 지금 모니터 배치에 맞춥니다. 모든 모니터를 벗어나면 `None` 입니다([`fit`]).
pub(super) fn fit_to_screens<R: Runtime>(
    app: &AppHandle<R>,
    position: (f64, f64),
    size: (f64, f64),
) -> Option<(f64, f64)> {
    let areas: Vec<ScreenRect> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|monitor| {
            let area = monitor.work_area();
            ScreenRect::from_physical(area.position, area.size, monitor.scale_factor())
        })
        .collect();
    fit(position, size, &areas)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 논리 픽셀 사각형을 만듭니다.
    fn rect(x: f64, y: f64, width: f64, height: f64) -> ScreenRect {
        ScreenRect {
            x,
            y,
            width,
            height,
        }
    }

    /// 창 이름과 사각형의 목록(최근 사용 순)입니다.
    fn windows(list: &[(&str, ScreenRect)]) -> Vec<(String, ScreenRect)> {
        list.iter()
            .map(|(label, rect)| ((*label).to_owned(), *rect))
            .collect()
    }

    /// 왼쪽·위 변은 창 안이고 오른쪽·아래 변은 창 밖입니다. 맞닿은 창에서는 한쪽만 잡힙니다.
    #[test]
    fn edges_belong_to_one_window() {
        let list = windows(&[
            ("main", rect(100.0, 50.0, 200.0, 100.0)),
            ("doc-1", rect(300.0, 50.0, 200.0, 100.0)),
        ]);
        assert_eq!(hit(&list, 100.0, 50.0), Some("main"));
        assert_eq!(hit(&list, 299.9, 149.9), Some("main"));
        assert_eq!(hit(&list, 300.0, 60.0), Some("doc-1"));
        assert_eq!(hit(&list, 99.9, 60.0), None);
        assert_eq!(hit(&list, 150.0, 150.0), None);
        assert_eq!(hit(&list, 500.0, 60.0), None);
    }

    /// 겹친 자리는 앞선(최근에 쓴) 창이고, 겹치지 않은 자리는 뒤 창입니다. 창이 없으면 아무것도 없습니다.
    #[test]
    fn overlapping_windows_prefer_recent_use() {
        let back = ("main", rect(0.0, 0.0, 400.0, 400.0));
        let front = ("doc-1", rect(200.0, 200.0, 400.0, 400.0));
        let list = windows(&[front, back]);
        assert_eq!(hit(&list, 300.0, 300.0), Some("doc-1"));
        assert_eq!(hit(&list, 100.0, 100.0), Some("main"));
        assert_eq!(
            hit(&windows(&[back, front]), 300.0, 300.0),
            Some("main"),
            "순서가 바뀌면 결과도 바뀝니다"
        );
        assert_eq!(hit(&[], 0.0, 0.0), None);
    }

    /// 주 모니터의 왼쪽이나 위에 놓인 보조 모니터의 음수 좌표도 찾습니다.
    #[test]
    fn negative_coordinates_are_supported() {
        let list = windows(&[("main", rect(-1500.0, -900.0, 800.0, 600.0))]);
        assert_eq!(hit(&list, -1500.0, -900.0), Some("main"));
        assert_eq!(hit(&list, -701.0, -301.0), Some("main"));
        assert_eq!(hit(&list, -700.0, -301.0), None);
        assert_eq!(hit(&list, 0.0, 0.0), None);
    }

    /// 배율이 다른 모니터의 값도 각자의 배율로 되돌리면 같은 좌표계에 놓입니다.
    #[test]
    fn physical_values_use_their_own_scale() {
        let position = |x, y| PhysicalPosition::new(x, y);
        let size = PhysicalSize::new(1600, 1200);
        assert_eq!(
            ScreenRect::from_physical(position(200, 100), size, 2.0),
            rect(100.0, 50.0, 800.0, 600.0)
        );
        assert_eq!(
            ScreenRect::from_physical(position(-1600, 100), size, 1.0),
            rect(-1600.0, 100.0, 1600.0, 1200.0)
        );
    }

    /// 화면 안의 자리는 그대로, 모든 모니터를 벗어난 자리는 버리고, 메뉴 막대 위로 나간 자리는 내립니다.
    #[test]
    fn new_window_stays_reachable() {
        let size = (1200.0, 800.0);
        // 메뉴 막대(25)를 뺀 주 모니터와 그 왼쪽의 보조 모니터입니다.
        let areas = [
            rect(0.0, 25.0, 1440.0, 875.0),
            rect(-1920.0, -100.0, 1920.0, 1080.0),
        ];
        assert_eq!(
            fit((300.0, 200.0), size, &areas),
            Some((300.0, 200.0)),
            "아래로 조금 나가는 것은 둡니다"
        );
        assert_eq!(
            fit((-1800.0, -50.0), size, &areas),
            Some((-1800.0, -50.0)),
            "보조 모니터"
        );
        assert_eq!(fit((100.0, -10.0), size, &areas), Some((100.0, 25.0)));
        assert_eq!(fit((5000.0, 200.0), size, &areas), None);
        assert_eq!(fit((100.0, 900.0), size, &areas), None, "맞닿기만 한 자리");
        assert_eq!(
            fit((5000.0, 200.0), size, &[]),
            Some((5000.0, 200.0)),
            "모니터를 모르면 그대로"
        );
    }

    /// 창 기준 위치와 제목 막대 높이를 계산합니다. 첫 값은 실제 앱에서 잰 것입니다(창 (60,120) 1100×760, 웹뷰 높이 728).
    #[test]
    fn pointer_is_measured_from_the_webview() {
        let inset = layout_inset(760.0, &rect(0.0, 0.0, 1100.0, 728.0));
        assert_eq!(inset, Point { x: 0.0, y: 32.0 });
        let local = |point, outer| {
            let state = PointerState::new(false, point, outer, inset);
            assert_eq!((state.x, state.y), point, "화면 위치는 그대로입니다");
            assert_eq!(state.inset, inset);
            (state.local.x, state.local.y)
        };
        assert_eq!(local((182.0, 207.0), (60.0, 120.0)), (122.0, 55.0));
        assert_eq!(
            local((10.0, 100.0), (60.0, 120.0)),
            (-50.0, -52.0),
            "창의 왼쪽 위로 벗어난 점"
        );
        assert_eq!(
            local((-1400.0, -800.0), (-1500.0, -900.0)),
            (100.0, 68.0),
            "왼쪽 위 모니터의 창"
        );
    }

    /// 제목 막대가 가리는 것이 없으면(전체 화면 등) 0 이고, 아래쪽 여백은 위쪽 거리에 섞이지 않습니다.
    #[test]
    fn inset_counts_only_the_covered_top() {
        assert_eq!(
            layout_inset(900.0, &rect(0.0, 0.0, 1440.0, 900.0)),
            Point { x: 0.0, y: 0.0 }
        );
        assert_eq!(
            layout_inset(760.0, &rect(2.0, 10.0, 1096.0, 718.0)),
            Point { x: 2.0, y: 32.0 }
        );
    }

    /// Cocoa 좌표는 어느 모니터에서든 주 모니터 높이로 뒤집고, 그 결과는 창 사각형과 같은 좌표계입니다.
    #[test]
    fn cocoa_points_flip_around_the_main_display() {
        let flip = |x, y_up| from_cocoa((x, y_up), 900.0);
        assert_eq!(flip(0.0, 900.0), (0.0, 0.0), "주 모니터 왼쪽 위");
        assert_eq!(flip(700.5, 0.0), (700.5, 900.0), "주 모니터 아래 변");
        assert_eq!(flip(100.0, 1000.0), (100.0, -100.0), "위쪽 모니터");
        assert_eq!(flip(100.0, -200.0), (100.0, 1100.0), "아래쪽 모니터");
        assert_eq!(flip(-1500.0, 500.0), (-1500.0, 400.0), "왼쪽 모니터");

        // 위쪽 모니터에 놓인 창: Cocoa 로 y 1000~1600, 뒤집으면 -700~-100 입니다.
        let list = windows(&[("doc-1", rect(50.0, -700.0, 800.0, 600.0))]);
        let (x, y) = flip(100.0, 1300.0);
        assert_eq!(hit(&list, x, y), Some("doc-1"));
        let (x, y) = flip(100.0, 950.0);
        assert_eq!(hit(&list, x, y), None);
    }

    /// 응답의 JSON 모양은 프런트와 맺은 계약과 같습니다.
    #[test]
    fn hit_matches_the_frontend_contract() {
        let found = WindowHit {
            label: "doc-1".into(),
            current: false,
        };
        assert_eq!(
            serde_json::to_value(Some(found)).unwrap(),
            serde_json::json!({ "label": "doc-1", "current": false })
        );
        assert!(serde_json::to_value(None::<WindowHit>).unwrap().is_null());
        let inset = Point { x: 0.0, y: 32.0 };
        let pointer = PointerState::new(true, (700.5, -20.0), (0.0, 0.0), inset);
        assert_eq!(
            serde_json::to_value(pointer).unwrap(),
            serde_json::json!({
                "pressed": true,
                "x": 700.5,
                "y": -20.0,
                "local": { "x": 700.5, "y": -52.0 },
                "inset": { "x": 0.0, "y": 32.0 }
            })
        );
    }
}
