// PDFKit(macOS 미리보기 계열) 검증기: PDF를 열어 지정 쪽의 주석 목록을 출력하고,
// 주석을 포함해 PNG로 렌더한 뒤 각 주석 중심 픽셀 색을 JSON으로 출력합니다.
// 사용법: swift pdfkit-check.swift <pdf> <out.png> [쪽 인덱스]
import AppKit
import Foundation
import PDFKit

/// 주석 정보를 모으고 쪽을 렌더해 결과 JSON을 표준 출력에 씁니다.
func main() {
    let args = CommandLine.arguments
    guard args.count >= 3 else {
        print("{\"error\":\"usage\"}")
        exit(2)
    }
    let url = URL(fileURLWithPath: args[1])
    let outPng = URL(fileURLWithPath: args[2])
    let pageIndex = args.count > 3 ? Int(args[3]) ?? 0 : 0
    guard let doc = PDFDocument(url: url), let page = doc.page(at: pageIndex) else {
        print("{\"error\":\"PDFKit open failed\"}")
        exit(1)
    }
    let box = page.bounds(for: .mediaBox)
    let scale: CGFloat = 800.0 / box.width
    let w = Int(box.width * scale), h = Int(box.height * scale)
    // 쪽을 주석 포함으로 비트맵 컨텍스트에 그림
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs,
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { exit(1) }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.scaleBy(x: scale, y: scale)
    ctx.translateBy(x: -box.origin.x, y: -box.origin.y)
    page.draw(with: .mediaBox, to: ctx)
    guard let img = ctx.makeImage() else { exit(1) }
    let rep = NSBitmapImageRep(cgImage: img)
    if let data = rep.representation(using: .png, properties: [:]) {
        try? data.write(to: outPng)
    }
    var annots: [[String: Any]] = []
    for a in page.annotations {
        let b = a.bounds
        // 주석 중심 픽셀(비트맵은 위쪽이 0행)
        let cx = Int((b.midX - box.origin.x) * scale)
        let cy = Int((b.midY - box.origin.y) * scale)
        var px: [Int] = []
        if cx >= 0, cx < w, cy >= 0, cy < h, let c = rep.colorAt(x: cx, y: h - 1 - cy) {
            px = [Int(c.redComponent * 255), Int(c.greenComponent * 255), Int(c.blueComponent * 255)]
        }
        annots.append([
            "type": a.type ?? "nil",
            "bounds": [b.minX, b.minY, b.maxX, b.maxY],
            "contents": a.contents ?? "",
            "center_rgb": px,
        ])
    }
    let result: [String: Any] = [
        "pdfkit_open": true,
        "page_count": doc.pageCount,
        "page": pageIndex,
        "annotations": annots,
        "png": outPng.path,
    ]
    let json = try! JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    print(String(data: json, encoding: .utf8)!)
}

main()
