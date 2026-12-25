// PDFKit(macOS 미리보기 엔진)으로 우리 주석 하나를 고쳐 다시 저장합니다(주석 테스트 전용).
// 다른 프로그램이 우리 주석을 옮기거나 색·내용을 바꾼 경우를 흉내 냅니다.
//
// 사용법: pdfkit-edit <입력 pdf> <출력 pdf> <쪽> <NM> <dx> <dy> <#rrggbb 또는 -> [새 내용]
// 결과(고친 주석의 PDFKit 값)를 JSON 한 줄로 표준 출력에 씁니다.
import AppKit
import Foundation
import PDFKit

/// `#rrggbb` 를 NSColor 로 바꿉니다.
func color(fromHex hex: String) -> NSColor? {
    let s = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
    guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
    return NSColor(
        deviceRed: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255,
        blue: CGFloat(v & 0xff) / 255, alpha: 1)
}

/// 인자를 읽어 주석을 고치고 저장합니다.
func main() {
    let args = CommandLine.arguments
    guard args.count >= 8 else {
        print("{\"error\":\"usage\"}")
        exit(2)
    }
    guard let doc = PDFDocument(url: URL(fileURLWithPath: args[1])),
        let page = doc.page(at: Int(args[3]) ?? 0)
    else {
        print("{\"error\":\"open failed\"}")
        exit(1)
    }
    let nm = args[4]
    let dx = CGFloat(Double(args[5]) ?? 0)
    let dy = CGFloat(Double(args[6]) ?? 0)
    let newColor = args[7] == "-" ? nil : color(fromHex: args[7])
    let newContents = args.count > 8 ? args[8] : nil
    guard
        let target = page.annotations.first(where: {
            ($0.annotationKeyValues["/NM" as AnyHashable] as? String) == nm
        })
    else {
        print("{\"error\":\"not found\"}")
        exit(1)
    }
    target.bounds = target.bounds.offsetBy(dx: dx, dy: dy)
    if let c = newColor { target.color = c }
    if let text = newContents { target.contents = text }
    guard doc.write(to: URL(fileURLWithPath: args[2])) else {
        print("{\"error\":\"write failed\"}")
        exit(1)
    }
    let b = target.bounds
    print("{\"ok\":true,\"type\":\"\(target.type ?? "")\",\"bounds\":[\(b.minX),\(b.minY),\(b.maxX),\(b.maxY)]}")
}

main()
