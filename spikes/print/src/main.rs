//! M3 인쇄 검증(macOS): 창 하나를 띄우고 PDFKit 인쇄 작업을 그 창에 붙는 시트로 엽니다.
//!
//! 실행: `cargo run --manifest-path spikes/print/Cargo.toml -- <PDF 경로>`
//! 기대: 빈 창 위에 macOS 인쇄 대화상자(미리보기·프린터·쪽 범위)가 시트로 붙어 뜹니다.
//! "PDF로 저장" 이나 취소로 닫은 뒤 창을 닫으면 끝납니다.
//!
//! 메모리: `PDFDocument initWithURL:` 은 파일을 CGPDFDocument 로 열어 필요한 쪽만 읽습니다
//! (파일 전체를 메모리에 올리지 않음). 실행 전후 RSS 는 Activity Monitor 나 `ps -o rss -p <pid>` 로 봅니다.

#[cfg(target_os = "macos")]
fn main() {
    use objc2::rc::Retained;
    use objc2::{AllocAnyThread, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSPrintInfo, NSWindow,
        NSWindowStyleMask,
    };
    use objc2_foundation::{NSCopying, NSPoint, NSRect, NSSize, NSString, NSURL};
    use objc2_pdf_kit::{PDFDocument, PDFPrintScalingMode};

    let path = std::env::args().nth(1).expect("PDF 경로를 인자로 주세요");
    let mtm = MainThreadMarker::new().expect("메인 스레드에서 실행해야 합니다");

    let app = NSApplication::sharedApplication(mtm);
    app.setActivationPolicy(NSApplicationActivationPolicy::Regular);

    // 시트를 붙일 창입니다(앱 셸에서는 Tauri 메인 창이 이 역할을 합니다).
    let rect = NSRect::new(NSPoint::new(200.0, 200.0), NSSize::new(900.0, 640.0));
    let style = NSWindowStyleMask::Titled | NSWindowStyleMask::Closable | NSWindowStyleMask::Resizable;
    let window: Retained<NSWindow> = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(mtm),
            rect,
            style,
            NSBackingStoreType::Buffered,
            false,
        )
    };
    unsafe { window.setReleasedWhenClosed(false) };
    window.setTitle(&NSString::from_str("mPDF 인쇄 검증"));
    window.makeKeyAndOrderFront(None);
    #[allow(deprecated)]
    app.activateIgnoringOtherApps(true);

    let url = NSURL::fileURLWithPath(&NSString::from_str(&path));
    let document = unsafe { PDFDocument::initWithURL(PDFDocument::alloc(), &url) }
        .expect("PDF 를 열지 못했습니다");
    println!(
        "열기: {} 쪽, 잠김={}, 인쇄 허용={}",
        unsafe { document.pageCount() },
        unsafe { document.isLocked() },
        unsafe { document.allowsPrinting() },
    );

    // 인쇄 정보를 비워(None) 넘기면 인쇄 대화상자가 인쇄 세션 없이 열리다 PrintCore 에서 충돌했습니다
    // (`PJCSessionHasApplicationSetPrinter`, 0x148). 공유 인쇄 정보의 복사본을 넘깁니다.
    let print_info = NSPrintInfo::sharedPrintInfo().copy();
    let operation = unsafe {
        document.printOperationForPrintInfo_scalingMode_autoRotate(
            Some(&print_info),
            PDFPrintScalingMode::PageScaleToFit,
            true,
            mtm,
        )
    }
    .expect("인쇄 작업을 만들지 못했습니다");
    operation.setJobTitle(Some(&NSString::from_str("mPDF 인쇄 검증")));
    unsafe {
        operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
            &window,
            None,
            None,
            std::ptr::null_mut(),
        );
    }
    println!("인쇄 시트를 요청했습니다. 대화상자가 창에 붙어 떠야 합니다.");

    // `document`·`operation` 은 이 함수가 끝날 때까지(앱이 도는 동안) 살아 있습니다.
    app.run();
    drop((operation, document));
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("이 검증은 macOS 전용입니다.");
}
