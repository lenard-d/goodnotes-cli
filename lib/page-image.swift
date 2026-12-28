import AppKit
import CoreGraphics

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

// Arguments: one-page.pdf output longest-side-in-pixels maximum-bytes. Prints the MIME type and the pixel size.
let args = CommandLine.arguments
guard args.count == 5, let longest = Double(args[3]), let limit = Int(args[4]) else { fail("Use: page-image PDF OUTPUT PIXELS BYTES") }
guard let page = CGPDFDocument(URL(fileURLWithPath: args[1]) as CFURL)?.page(at: 1) else { fail("The rendered page cannot be read.") }
let size = page.getBoxRect(.mediaBox).size

func render(_ pixels: Double) -> NSBitmapImageRep {
    let scale = pixels / max(size.width, size.height)
    let width = max(1, Int((size.width * scale).rounded())), height = max(1, Int((size.height * scale).rounded()))
    guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { fail("Cannot create the page image.") }
    context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.interpolationQuality = .high
    context.scaleBy(x: Double(width) / size.width, y: Double(height) / size.height)
    context.drawPDFPage(page)
    return NSBitmapImageRep(cgImage: context.makeImage()!)
}

// PNG keeps handwriting sharp. Pages with photos become too large, so they use JPEG and then fewer pixels.
var pixels = longest
while pixels >= 200 {
    let image = render(pixels)
    let variants: [(String, NSBitmapImageRep.FileType, [NSBitmapImageRep.PropertyKey: Any])] = [
        ("image/png", .png, [:]), ("image/jpeg", .jpeg, [.compressionFactor: 0.85]), ("image/jpeg", .jpeg, [.compressionFactor: 0.6])]
    for (type, format, properties) in variants {
        guard let data = image.representation(using: format, properties: properties), data.count <= limit else { continue }
        try data.write(to: URL(fileURLWithPath: args[2]))
        print("\(type) \(image.pixelsWide) \(image.pixelsHigh)")
        exit(0)
    }
    pixels *= 0.75
}
fail("The page image is larger than the size limit.")
