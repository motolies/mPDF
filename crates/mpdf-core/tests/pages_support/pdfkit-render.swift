// PDFKit(macOS 미리보기 계열) 렌더 검증기(쪽 작업 M3).
// 지정한 쪽을 화면에 보이는 방향(쪽 회전 반영)으로 1pt = 1px 크기로 그려 RGBA 원시 바이트(위 행부터)
// 파일 `<출력 폴더>/p<쪽>.rgba` 로 쓰고, 쪽마다 회전·크기·주석 목록을 JSON 한 줄로 출력합니다.
// 사용법: pdfkit-render <pdf> <출력 폴더> <쪽 번호...>
import AppKit
import Foundation
import PDFKit

/// 쪽을 그려 파일로 쓰고 결과 JSON 을 표준 출력에 씁니다.
func main() {
    let args = CommandLine.arguments
    guard args.count >= 4, let doc = PDFDocument(url: URL(fileURLWithPath: args[1])) else {
        print("{\"error\":\"PDFKit open failed\"}")
        exit(1)
    }
    let outDir = URL(fileURLWithPath: args[2])
    var pages: [[String: Any]] = []
    for arg in args[3...] {
        guard let index = Int(arg), let page = doc.page(at: index) else {
            print("{\"error\":\"no page \(arg)\"}")
            exit(1)
        }
        let box = page.bounds(for: .cropBox)
        let rotation = ((page.rotation % 360) + 360) % 360
        var w = Int(box.width.rounded())
        var h = Int(box.height.rounded())
        if rotation % 180 != 0 { swap(&w, &h) }
        // 썸네일은 쪽 회전을 반영해 보이는 그대로(주석 포함) 그립니다.
        let image = page.thumbnail(of: NSSize(width: w, height: h), for: .cropBox)
        let cs = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                  space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { exit(1) }
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        var proposed = CGRect(x: 0, y: 0, width: w, height: h)
        guard let cg = image.cgImage(forProposedRect: &proposed, context: nil, hints: nil) else { exit(1) }
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        guard let raw = ctx.data else { exit(1) }
        let data = Data(bytes: raw, count: w * h * 4)
        try! data.write(to: outDir.appendingPathComponent("p\(index).rgba"))
        let annots = page.annotations.map { a -> [String: Any] in
            ["type": a.type ?? "nil", "bounds": [a.bounds.minX, a.bounds.minY, a.bounds.maxX, a.bounds.maxY]]
        }
        pages.append(["page": index, "rotation": rotation, "width": w, "height": h, "annotations": annots])
    }
    let result: [String: Any] = ["page_count": doc.pageCount, "pages": pages]
    let json = try! JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    print(String(data: json, encoding: .utf8)!)
}

main()
