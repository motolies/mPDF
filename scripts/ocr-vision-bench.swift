// macOS Vision 인식 단계만 측정합니다. ./target/tmp 아래에서 swiftc -O 로 빌드해 실행합니다.
// 인수는 설정당 반복할 쪽 수(기본 8)입니다. 8개 워커를 비교할 때 8의 배수를 권장합니다.
import AppKit
import Foundation
import Vision
import CoreText

let samples = [
    "오래된 책을 펼치니 나무 사이로 비친 햇살과 물결이 떠올랐다.",
    "우리는 천천히 강둑을 걸으며 앞으로 다가올 계절을 이야기했다.",
    "새벽부터 비가 내려 오늘 아침 기온은 어제보다 조금 낮았다.",
    "문서의 본문은 한국어로 작성하며 영어와 숫자도 함께 사용합니다.",
    "빠른 검색을 위해 페이지의 위치와 원래 글자의 크기를 기록한다.",
    "The quick brown fox jumps over the lazy dog. Chapter 12.",
    "전체 자료의 크기는 약 500 MB이고 평균 높이는 28.5 cm이다.",
    "A4 용지에 인쇄한 PDF 문서에서 첫 번째 문장을 찾아보세요."
]
let lines = (0..<40).map { samples[$0 % samples.count] }

/// 합성 인쇄 문서를 RGBA 그림으로 그립니다.
func render(_ dpi: Int) -> CGImage {
    let scale = CGFloat(dpi) / 72
    let w = Int(595 * scale), h = Int(842 * scale)
    let ctx = CGContext(data:nil, width:w, height:h, bitsPerComponent:8, bytesPerRow:w*4,
                        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    ctx.scaleBy(x: scale, y: scale)
    ctx.setFillColor(gray:1, alpha:1)
    ctx.fill(CGRect(x:0, y:0, width:596, height:843))
    ctx.setFillColor(gray:0, alpha:1)
    for (i, line) in lines.enumerated() {
        let font = CTFontCreateWithName("AppleSDGothicNeo-Regular" as CFString, CGFloat(10 + i/16), nil)
        let str = NSAttributedString(string:line, attributes:[NSAttributedString.Key(kCTFontAttributeName as String):font])
        ctx.textPosition = CGPoint(x:55, y:780-18*i)
        CTLineDraw(CTLineCreateWithAttributedString(str), ctx)
    }
    return ctx.makeImage()!
}

/// 앱과 같은 언어와 판으로 인식하고 각 단어의 상자를 구합니다.
func recognize(_ image: CGImage) throws -> String {
    let request = VNRecognizeTextRequest()
    request.revision = VNRecognizeTextRequestRevision3
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["ko-KR", "en-US"]
    request.usesLanguageCorrection = true
    try VNImageRequestHandler(cgImage:image).perform([request])
    let observations = (request.results ?? []).sorted { $0.boundingBox.maxY > $1.boundingBox.maxY }
    return observations.compactMap { observation -> String? in
        guard let best = observation.topCandidates(1).first else { return nil }
        let text = best.string
        for word in text.split(whereSeparator: { $0.isWhitespace }) {
            _ = try? best.boundingBox(for:word.startIndex..<word.endIndex)
        }
        return text
    }.joined(separator:"\n")
}

/// 공백·문장부호 포함, 줄바꿈 제외 문자 오류율을 구합니다.
func errorRate(_ recognized: String) -> Double {
    let source = Array(lines.joined()), result = Array(recognized.filter { $0 != "\n" })
    var prev = Array(0...result.count), next = prev
    for (i,a) in source.enumerated() {
        next[0] = i+1
        for (j,b) in result.enumerated() {
            next[j+1] = min(prev[j+1]+1, next[j]+1, prev[j]+(a == b ? 0 : 1))
        }
        swap(&prev,&next)
    }
    return 100 * Double(prev.last!) / Double(source.count)
}

/// 앱에서 직접 열 수 있는 글자층 없는 300dpi 합성 스캔 책을 만듭니다.
func generateBook(_ pages: Int) {
    let image = render(300)
    let file = URL(fileURLWithPath:"target/tmp/vision-bench/sample-\(pages).pdf")
    try! FileManager.default.createDirectory(at:file.deletingLastPathComponent(), withIntermediateDirectories:true)
    var box = CGRect(x:0, y:0, width:595, height:842)
    let pdf = CGContext(file as CFURL, mediaBox:&box, nil)!
    for _ in 0..<pages {
        pdf.beginPDFPage(nil)
        pdf.draw(image, in:box)
        pdf.endPDFPage()
    }
    pdf.closePDF()
    print(file.path)
}

/// 다른 엔진에서 같은 250dpi 이미지와 정답 텍스트를 쓰도록 저장합니다.
func exportComparison() throws {
    let dir = URL(fileURLWithPath:"target/tmp/ocr-compare")
    try FileManager.default.createDirectory(at:dir, withIntermediateDirectories:true)
    let data = NSBitmapImageRep(cgImage:render(250)).representation(using:.png,properties:[:])!
    try data.write(to:dir.appendingPathComponent("sample.png"))
    try lines.joined(separator:"\n").write(to:dir.appendingPathComponent("sample.txt"), atomically:false, encoding:.utf8)
}

if CommandLine.arguments.dropFirst().first == "--compare" {
    try exportComparison()
    exit(0)
}

// 저장소 루트에서 실행합니다. --sample 1 로 합성 PDF 한 쪽만 만들 수 있습니다.
if CommandLine.arguments.dropFirst().first == "--sample" {
    let pages = Int(CommandLine.arguments.dropFirst(2).first ?? "1")!
    precondition(pages > 0)
    generateBook(pages)
    exit(0)
}

let count = Int(CommandLine.arguments.dropFirst().first ?? "8")!
precondition(count > 0)
for dpi in [200,250,300] {
    let image = render(dpi)
    let result = try autoreleasepool { try recognize(image) }
    print("dpi=\(dpi) CER=\(errorRate(result))%")
    for workers in [1,2,3,4,6,8] {
        let start = ProcessInfo.processInfo.systemUptime
        DispatchQueue.concurrentPerform(iterations:workers) { worker in
            for _ in stride(from:worker, to:count, by:workers) {
                autoreleasepool { _ = try! recognize(image) }
            }
        }
        let duration = ProcessInfo.processInfo.systemUptime - start
        print("workers=\(workers) count=\(count) seconds/page=\(duration/Double(count))")
        fflush(stdout)
    }
}
