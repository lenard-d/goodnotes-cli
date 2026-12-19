import Foundation
import PDFKit
import CoreGraphics

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

let args = Array(CommandLine.arguments.dropFirst())
guard args.count == 2 else { fail("Use: pdf-tool info|blank FILE.pdf") }
if args[0] == "blank" {
    guard !FileManager.default.fileExists(atPath: args[1]) else { fail("The PDF output already exists.") }
    var box = CGRect(x: 0, y: 0, width: 595.2756, height: 841.8898)
    guard let context = CGContext(URL(fileURLWithPath: args[1]) as CFURL, mediaBox: &box, nil) else { fail("Cannot create the blank PDF.") }
    context.beginPDFPage(nil)
    context.setFillColor(gray: 1, alpha: 1)
    context.fill(box)
    context.endPDFPage()
    context.closePDF()
    exit(0)
}
guard args[0] == "info" else { fail("Use: pdf-tool info|blank FILE.pdf") }
guard let pdf = PDFDocument(url: URL(fileURLWithPath: args[1])), !pdf.isEncrypted, pdf.pageCount > 0 else {
    fail("The output is not an accessible PDF with pages.")
}
let pages: [[String: Any]] = (0..<pdf.pageCount).map { index in
    guard let page = pdf.page(at: index) else { fail("A PDF page is unavailable.") }
    let box = page.bounds(for: .mediaBox)
    return ["index": index + 1, "rotation": page.rotation, "width": box.width, "height": box.height]
}
// The first page text identifies the same material under another file name, such as an annotated copy.
let firstPageText = String((pdf.page(at: 0)?.string ?? "").prefix(4000))
let data = try JSONSerialization.data(withJSONObject: ["pageCount": pdf.pageCount, "pages": pages, "firstPageText": firstPageText], options: [.sortedKeys])
FileHandle.standardOutput.write(data)
