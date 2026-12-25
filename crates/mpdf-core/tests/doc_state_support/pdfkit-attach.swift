// PDFKit·CoreGraphics 로 첨부를 확인하고, PDFKit 으로 주석을 달아 다시 저장하는 헤드리스 도구입니다.
// 사용법: pdfkit-attach check <pdf> | annotate <in> <out>
import AppKit
import Foundation
import PDFKit

/// 이름 트리 노드를 내려가며 (트리 키, 파일 이름, 내용)을 모읍니다.
func walk(_ node: CGPDFDictionaryRef, _ out: inout [[String: Any]], _ depth: Int) {
    if depth > 16 { return }
    var names: CGPDFArrayRef?
    if CGPDFDictionaryGetArray(node, "Names", &names), let names {
        var i = 0
        while i + 1 < CGPDFArrayGetCount(names) {
            var item: [String: Any] = [:]
            var key: CGPDFStringRef?
            if CGPDFArrayGetString(names, i, &key), let key { item["key"] = (CGPDFStringCopyTextString(key) as String?) ?? "" }
            var spec: CGPDFDictionaryRef?
            if CGPDFArrayGetDictionary(names, i + 1, &spec), let spec {
                for k in ["UF", "F"] {
                    var s: CGPDFStringRef?
                    if CGPDFDictionaryGetString(spec, k, &s), let s { item[k] = (CGPDFStringCopyTextString(s) as String?) ?? "" }
                }
                var ef: CGPDFDictionaryRef?
                var stream: CGPDFStreamRef?
                var format = CGPDFDataFormat.raw
                if CGPDFDictionaryGetDictionary(spec, "EF", &ef), let ef, CGPDFDictionaryGetStream(ef, "F", &stream), let stream,
                   let data = CGPDFStreamCopyData(stream, &format) {
                    item["data"] = (data as Data).base64EncodedString()
                }
            }
            out.append(item)
            i += 2
        }
    }
    var kids: CGPDFArrayRef?
    if CGPDFDictionaryGetArray(node, "Kids", &kids), let kids {
        for i in 0..<CGPDFArrayGetCount(kids) {
            var kid: CGPDFDictionaryRef?
            if CGPDFArrayGetDictionary(kids, i, &kid), let kid { walk(kid, &out, depth + 1) }
        }
    }
}

/// 문서의 쪽 수·0쪽 주석 내용·첨부 목록을 JSON 한 줄로 출력합니다.
func check(_ path: String) {
    guard let doc = PDFDocument(url: URL(fileURLWithPath: path)) else {
        print("{\"open\":false}")
        return
    }
    var items: [[String: Any]] = []
    var names: CGPDFDictionaryRef?
    var tree: CGPDFDictionaryRef?
    if let catalog = doc.documentRef?.catalog, CGPDFDictionaryGetDictionary(catalog, "Names", &names), let names,
       CGPDFDictionaryGetDictionary(names, "EmbeddedFiles", &tree), let tree { walk(tree, &items, 0) }
    let annots = doc.page(at: 0)?.annotations.map { $0.contents ?? "" } ?? []
    let result: [String: Any] = [
        "open": true, "locked": doc.isLocked, "pages": doc.pageCount, "attachments": items, "annotations": annots,
    ]
    print(String(data: try! JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]), encoding: .utf8)!)
}

/// 0쪽에 사각형 주석 하나를 더해 `write(to:)` 로 다시 저장합니다.
func annotate(_ input: String, _ output: String) {
    guard let doc = PDFDocument(url: URL(fileURLWithPath: input)), let page = doc.page(at: 0) else { exit(1) }
    let a = PDFAnnotation(bounds: CGRect(x: 40, y: 40, width: 80, height: 60), forType: .square, withProperties: nil)
    a.contents = "PDFKit 추가"
    a.userName = "PDFKit"
    page.addAnnotation(a)
    exit(doc.write(to: URL(fileURLWithPath: output)) ? 0 : 1)
}

let args = CommandLine.arguments
if args.count == 3, args[1] == "check" { check(args[2]) }
else if args.count == 4, args[1] == "annotate" { annotate(args[2], args[3]) }
else { exit(2) }
