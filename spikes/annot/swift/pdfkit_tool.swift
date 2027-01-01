// PDFKit 기반 보조 도구입니다.
// 사용법:
//   swift pdfkit_tool.swift fixtures <출력폴더>        시험용 PDF(텍스트·이미지·타 프로그램 주석)를 만듭니다.
//   swift pdfkit_tool.swift dump <pdf>                 쪽별 주석 종류와 속성을 JSON으로 출력합니다.
//   swift pdfkit_tool.swift render <pdf> <출력폴더> <배율>  PDFKit으로 주석을 포함해 쪽별 PNG를 만듭니다.
import AppKit
import CoreText
import Foundation
import PDFKit

let pageW: CGFloat = 595
let pageH: CGFloat = 842

// 본문 줄 목록입니다. Rust 쪽 텍스트 레이어 시험이 같은 문구를 찾습니다.
let bodyLines: [String] = [
    "mPDF 주석 스파이크 시험 문서입니다.",
    "The quick brown fox jumps over the lazy dog.",
    "형광펜은 이 문장 위에 칠합니다. Highlight target line.",
    "밑줄은 이 문장 아래에 긋습니다. Underline target line.",
    "취소선은 이 문장을 가로지릅니다. Strikeout target line.",
    "가나다라마바사 아자차카타파하 0123456789",
    "Lorem ipsum dolor sit amet, consectetur adipiscing elit.",
]

// 한 줄 문자열을 CoreText로 지정 위치에 그립니다(텍스트 레이어가 남습니다).
func drawLine(_ ctx: CGContext, _ text: String, x: CGFloat, y: CGFloat, size: CGFloat) {
    let font = CTFontCreateWithName("AppleSDGothicNeo-Regular" as CFString, size, nil)
    let attrs: [NSAttributedString.Key: Any] = [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1),
    ]
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attrs))
    ctx.textPosition = CGPoint(x: x, y: y)
    CTLineDraw(line, ctx)
}

// 본문을 그리는 공통 함수입니다. 줄 기준선 y는 760에서 40씩 내려갑니다.
func drawBody(_ ctx: CGContext) {
    for (i, l) in bodyLines.enumerated() {
        drawLine(ctx, l, x: 60, y: 760 - CGFloat(i) * 40, size: 16)
    }
}

// 텍스트 레이어가 있는 1쪽 PDF를 만듭니다.
func makeTextPdf(_ url: URL) {
    var box = CGRect(x: 0, y: 0, width: pageW, height: pageH)
    let ctx = CGContext(url as CFURL, mediaBox: &box, nil)!
    ctx.beginPDFPage(nil)
    drawBody(ctx)
    ctx.endPDFPage()
    ctx.beginPDFPage(nil)
    drawLine(ctx, "2쪽: 빈 쪽에 가까운 시험 쪽입니다. Page two.", x: 60, y: 760, size: 16)
    ctx.endPDFPage()
    ctx.closePDF()
}

// 본문을 비트맵으로 그린 뒤 이미지 한 장만 있는 PDF를 만듭니다(텍스트 레이어 없음).
func makeImagePdf(_ url: URL) {
    let scale: CGFloat = 2
    let w = Int(pageW * scale), h = Int(pageH * scale)
    let bctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                         space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)!
    bctx.setFillColor(gray: 1, alpha: 1)
    bctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    bctx.scaleBy(x: scale, y: scale)
    drawBody(bctx)
    let img = bctx.makeImage()!
    var box = CGRect(x: 0, y: 0, width: pageW, height: pageH)
    let ctx = CGContext(url as CFURL, mediaBox: &box, nil)!
    ctx.beginPDFPage(nil)
    ctx.draw(img, in: box)
    ctx.endPDFPage()
    ctx.closePDF()
}

// 텍스트 PDF에 PDFKit으로 여러 종류의 주석을 넣어 "다른 프로그램이 만든 주석" 문서를 만듭니다.
func makeForeignPdf(src: URL, dst: URL) {
    let doc = PDFDocument(url: src)!
    let page = doc.page(at: 0)!

    let hl = PDFAnnotation(bounds: CGRect(x: 58, y: 676, width: 300, height: 22), forType: .highlight, withProperties: nil)
    hl.color = NSColor.systemGreen.withAlphaComponent(0.5)
    hl.contents = "PDFKit 형광펜"
    hl.userName = "PDFKit"
    page.addAnnotation(hl)

    let sq = PDFAnnotation(bounds: CGRect(x: 400, y: 380, width: 120, height: 80), forType: .square, withProperties: nil)
    sq.color = .systemPurple
    let b = PDFBorder(); b.lineWidth = 3; sq.border = b
    sq.contents = "PDFKit 사각형"
    page.addAnnotation(sq)

    let ft = PDFAnnotation(bounds: CGRect(x: 60, y: 380, width: 300, height: 40), forType: .freeText, withProperties: nil)
    ft.contents = "PDFKit FreeText 한글"
    ft.font = NSFont(name: "AppleSDGothicNeo-Regular", size: 14)
    ft.fontColor = .systemRed
    ft.color = .clear
    page.addAnnotation(ft)

    let note = PDFAnnotation(bounds: CGRect(x: 530, y: 780, width: 20, height: 20), forType: .text, withProperties: nil)
    note.contents = "PDFKit 메모"
    note.color = .systemYellow
    page.addAnnotation(note)

    let ln = PDFAnnotation(bounds: CGRect(x: 60, y: 300, width: 250, height: 60), forType: .line, withProperties: nil)
    ln.startPoint = CGPoint(x: 5, y: 5)
    ln.endPoint = CGPoint(x: 240, y: 50)
    ln.endLineStyle = .openArrow
    ln.color = .systemBlue
    let lb = PDFBorder(); lb.lineWidth = 2; ln.border = lb
    page.addAnnotation(ln)

    let ink = PDFAnnotation(bounds: CGRect(x: 330, y: 280, width: 150, height: 80), forType: .ink, withProperties: nil)
    let p = NSBezierPath()
    p.move(to: CGPoint(x: 5, y: 5)); p.line(to: CGPoint(x: 70, y: 70)); p.line(to: CGPoint(x: 140, y: 10))
    ink.add(p)
    ink.color = .systemOrange
    let ib = PDFBorder(); ib.lineWidth = 2; ink.border = ib
    page.addAnnotation(ink)

    // PDFKit은 /T에 OS 사용자 이름을 자동으로 넣으므로 고정값으로 덮어씁니다.
    for a in page.annotations { a.userName = "PDFKit" }
    doc.write(to: dst)
}

// 색을 [r,g,b,a] 배열로 바꿉니다.
func colorArr(_ c: NSColor?) -> Any {
    guard let c = c, let rgb = c.usingColorSpace(.deviceRGB) else { return NSNull() }
    return [rgb.redComponent, rgb.greenComponent, rgb.blueComponent, rgb.alphaComponent].map { Double(round($0 * 1000) / 1000) }
}

// 주석 딕셔너리 값을 JSON으로 옮길 수 있는 형태로 바꿉니다.
func plain(_ v: Any?) -> Any {
    guard let v = v else { return NSNull() }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n }
    if let a = v as? [Any] { return a.map { plain($0) } }
    if let c = v as? NSColor { return colorArr(c) }
    if let d = v as? Date { return ISO8601DateFormatter().string(from: d) }
    return String(describing: type(of: v))
}

// PDF의 쪽별 주석 정보를 JSON으로 출력합니다.
func dump(_ url: URL) {
    guard let doc = PDFDocument(url: url) else { print("{\"error\":\"open failed\"}"); return }
    var pages: [[String: Any]] = []
    for i in 0..<doc.pageCount {
        let page = doc.page(at: i)!
        var annots: [[String: Any]] = []
        for a in page.annotations {
            var d: [String: Any] = [:]
            d["type"] = a.type ?? "nil"
            d["bounds"] = [a.bounds.origin.x, a.bounds.origin.y, a.bounds.width, a.bounds.height].map { Double(round($0 * 100) / 100) }
            d["color"] = colorArr(a.color)
            d["interiorColor"] = colorArr(a.interiorColor)
            d["borderWidth"] = a.border?.lineWidth ?? NSNull()
            d["contents"] = a.contents ?? NSNull()
            d["modificationDate"] = a.modificationDate.map { ISO8601DateFormatter().string(from: $0) } ?? NSNull()
            d["userName"] = a.userName ?? NSNull()
            if a.type == "FreeText" {
                d["fontName"] = a.font?.fontName ?? NSNull()
                d["fontSize"] = a.font?.pointSize ?? NSNull()
                d["fontColor"] = colorArr(a.fontColor)
            }
            if a.type == "Line" {
                d["start"] = [a.startPoint.x, a.startPoint.y]
                d["end"] = [a.endPoint.x, a.endPoint.y]
                d["endLineStyle"] = a.endLineStyle.rawValue
            }
            if a.type == "Ink" { d["inkPaths"] = a.paths?.count ?? 0 }
            if let q = a.quadrilateralPoints { d["quadPointCount"] = q.count }
            let kv = a.annotationKeyValues
            d["keys"] = kv.keys.map { String(describing: $0) }.sorted()
            for k in ["/NM", "/MPDFKind", "/CA", "/DA", "/IT", "/LE", "/L"] {
                if let v = kv[k as AnyHashable] ?? kv[String(k.dropFirst()) as AnyHashable] { d[k] = plain(v) }
            }
            // 주의: annotationKeyValues 는 /AP 와 알 수 없는 사용자 키를 노출하지 않습니다. AP 유무는 lopdf 검사 결과를 봅니다.
            annots.append(d)
        }
        pages.append(["page": i, "annotations": annots])
    }
    let data = try! JSONSerialization.data(withJSONObject: ["file": url.path, "pages": pages], options: [.prettyPrinted, .sortedKeys])
    print(String(data: data, encoding: .utf8)!)
}

// PDFKit으로 각 쪽을 주석과 함께 PNG로 그립니다.
func render(_ url: URL, outDir: URL, scale: CGFloat) {
    let doc = PDFDocument(url: url)!
    let base = url.deletingPathExtension().lastPathComponent
    for i in 0..<doc.pageCount {
        let page = doc.page(at: i)!
        let r = page.bounds(for: .mediaBox)
        let w = Int(r.width * scale), h = Int(r.height * scale)
        let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.scaleBy(x: scale, y: scale)
        page.draw(with: .mediaBox, to: ctx)
        let img = ctx.makeImage()!
        let rep = NSBitmapImageRep(cgImage: img)
        let png = rep.representation(using: .png, properties: [:])!
        let out = outDir.appendingPathComponent("\(base)-p\(i)-pdfkit.png")
        try! png.write(to: out)
        print(out.path)
    }
}

// JSON 파일을 읽어 배열로 돌려줍니다.
func readJson(_ path: String) -> [Any] {
    return try! JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as! [Any]
}

// 쪽마다 라벨 글만 있는 PDF 를 만듭니다. 설명은 [[{text,x,y,size}]] 형태의 JSON 입니다(바깥 배열이 쪽).
func makeLabels(_ url: URL, spec: [Any]) {
    var box = CGRect(x: 0, y: 0, width: pageW, height: pageH)
    let ctx = CGContext(url as CFURL, mediaBox: &box, nil)!
    for page in spec as! [[[String: Any]]] {
        ctx.beginPDFPage(nil)
        for l in page {
            let n = { (k: String) in CGFloat((l[k] as! NSNumber).doubleValue) }
            drawLine(ctx, l["text"] as! String, x: n("x"), y: n("y"), size: n("size"))
        }
        ctx.endPDFPage()
    }
    ctx.closePDF()
}

// /NM 이 같은 주석의 글·위치를 PDFKit 으로 바꿔 저장합니다(다른 뷰어의 편집 흉내).
// 편집 목록은 [{nm, contents?, bounds?: [x, y, 너비, 높이]}] 이고, 비어 있으면 그대로 다시 저장만 합니다.
func editFreeText(_ src: URL, _ dst: URL, edits: [Any]) {
    let doc = PDFDocument(url: src)!
    var touched: [String] = []
    for i in 0..<doc.pageCount {
        for a in doc.page(at: i)!.annotations {
            let nm = a.value(forAnnotationKey: PDFAnnotationKey(rawValue: "/NM")) as? String
            for e in edits as! [[String: Any]] where (e["nm"] as? String) == nm {
                if let c = e["contents"] as? String { a.contents = c }
                if let b = e["bounds"] as? [NSNumber] {
                    let v = b.map { CGFloat($0.doubleValue) }
                    a.bounds = CGRect(x: v[0], y: v[1], width: v[2], height: v[3])
                }
                touched.append(nm ?? "")
            }
        }
    }
    print("write=\(doc.write(to: dst)) touched=\(touched)")
}

let args = CommandLine.arguments
switch args.count > 1 ? args[1] : "" {
case "fixtures":
    let dir = URL(fileURLWithPath: args[2])
    let text = dir.appendingPathComponent("text.pdf")
    makeTextPdf(text)
    makeImagePdf(dir.appendingPathComponent("image.pdf"))
    makeForeignPdf(src: text, dst: dir.appendingPathComponent("foreign.pdf"))
    print("ok")
case "dump":
    dump(URL(fileURLWithPath: args[2]))
case "render":
    render(URL(fileURLWithPath: args[2]), outDir: URL(fileURLWithPath: args[3]), scale: CGFloat(Double(args[4]) ?? 1.5))
case "resave":
    // 미리보기처럼 PDFKit 으로 열어 그대로 다시 저장합니다(주석 1개는 내용만 바꿔 PDFKit 이 다시 쓰게 합니다).
    let doc = PDFDocument(url: URL(fileURLWithPath: args[2]))!
    if let a = doc.page(at: 0)?.annotations.first { a.contents = (a.contents ?? "") + " (PDFKit 수정)" }
    print(doc.write(to: URL(fileURLWithPath: args[3])))
case "labels":
    makeLabels(URL(fileURLWithPath: args[2]), spec: readJson(args[3]))
    print("ok")
case "ftedit":
    editFreeText(URL(fileURLWithPath: args[2]), URL(fileURLWithPath: args[3]), edits: readJson(args[4]))
case "encrypt":
    // 여는 암호 없이 소유자 암호만 건 사본을 만듭니다(문자열이 암호화된 문서 시험용).
    let doc = PDFDocument(url: URL(fileURLWithPath: args[2]))!
    print(doc.write(to: URL(fileURLWithPath: args[3]), withOptions: [.ownerPasswordOption: "owner"]))
default:
    print("usage: fixtures <dir> | dump <pdf> | render <pdf> <dir> <scale> | resave <in> <out> | labels <out> <json> | ftedit <in> <out> <json> | encrypt <in> <out>")
}
