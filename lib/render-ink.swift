import CoreGraphics
import Foundation
import ImageIO

struct Curve: Decodable {
    let control: [CGFloat]
    let end: [CGFloat]
    let width: CGFloat?  // set for pressure-sensitive strokes
}

struct StrokePath: Decodable {
    let start: [CGFloat]
    let curves: [Curve]
    let width: CGFloat?  // width at the start point of a pressure-sensitive stroke
}

struct Stroke: Decodable {
    let paths: [StrokePath]
    let width: CGFloat
    let color: [CGFloat]
}

struct Slide: Decodable {
    let number: Int
    let background: Int
    let width: CGFloat
    let height: CGFloat
    let elements: [Element]
}

struct PlacedImage: Decodable {
    let file: String
    let rect: [CGFloat]  // x, y, width, height in page units
    let crop: [CGFloat]  // visible part, same units
}

// Exactly one of the two is set. Elements are drawn in stored order.
struct Element: Decodable {
    let stroke: Stroke?
    let image: PlacedImage?
}

func rect(_ values: [CGFloat]) -> CGRect {
    CGRect(x: values[0], y: values[1], width: values[2], height: values[3])
}

func drawImage(_ image: PlacedImage, in context: CGContext) {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: image.file) as CFURL, nil),
          let picture = CGImageSourceCreateImageAtIndex(source, 0, nil) else { fatalError("Cannot read image") }
    let frame = rect(image.rect)
    context.saveGState()
    context.clip(to: rect(image.crop))
    // The page context has y pointing down; flip locally so the image is upright.
    context.translateBy(x: frame.minX, y: frame.maxY)
    context.scaleBy(x: 1, y: -1)
    context.draw(picture, in: CGRect(origin: .zero, size: frame.size))
    context.restoreGState()
}

func point(_ coordinates: [CGFloat]) -> CGPoint {
    CGPoint(x: coordinates[0], y: coordinates[1])
}

func drawStroke(_ stroke: Stroke, in context: CGContext) {
    let color = CGColor(
        red: stroke.color[0], green: stroke.color[1],
        blue: stroke.color[2], alpha: stroke.color[3]
    )
    context.setBlendMode(stroke.color[3] < 1 ? .multiply : .normal)
    context.setStrokeColor(color)
    context.setFillColor(color)
    context.setLineWidth(stroke.width)
    context.setLineCap(.round)
    context.setLineJoin(.round)
    for path in stroke.paths {
        let start = point(path.start)
        if path.curves.isEmpty {
            let size = path.width ?? stroke.width
            context.fillEllipse(in: CGRect(x: start.x - size / 2, y: start.y - size / 2,
                                           width: size, height: size))
            continue
        }
        if path.curves.allSatisfy({ $0.width != nil }) {
            // Pressure strokes: draw each curve with the mean width of its two ends.
            var from = start
            var fromWidth = path.width ?? stroke.width
            for curve in path.curves {
                context.setLineWidth((fromWidth + curve.width!) / 2)
                context.beginPath()
                context.move(to: from)
                context.addQuadCurve(to: point(curve.end), control: point(curve.control))
                context.strokePath()
                from = point(curve.end)
                fromWidth = curve.width!
            }
            continue
        }
        context.beginPath()
        context.move(to: start)
        for curve in path.curves {
            context.addQuadCurve(to: point(curve.end), control: point(curve.control))
        }
        context.strokePath()
    }
}

// Arguments: manifest.json output.pdf background-0.pdf [background-1.pdf ...]
let data = URL(fileURLWithPath: CommandLine.arguments[1])
let output = URL(fileURLWithPath: CommandLine.arguments[2])
let documents = CommandLine.arguments.dropFirst(3).map { CGPDFDocument(URL(fileURLWithPath: $0) as CFURL) }
let slides = try JSONDecoder().decode([Slide].self, from: Data(contentsOf: data))
guard !documents.isEmpty, documents.allSatisfy({ $0 != nil }), !slides.isEmpty,
      let pdf = CGContext(output as CFURL, mediaBox: nil, nil) else { fatalError("Cannot create PDF") }

for slide in slides {
    guard documents.indices.contains(slide.background),
          let page = documents[slide.background]!.page(at: slide.number),
          [0, 90, 180, 270].contains(page.rotationAngle) else {
        fatalError("Unexpected original PDF page \(slide.number) of background \(slide.background)")
    }
    // Goodnotes stores notes in the page as shown. A PDF page with /Rotate is drawn upright
    // into a box of the shown size, so notes and background line up.
    let crop = page.getBoxRect(.cropBox)
    let turned = page.rotationAngle % 180 != 0
    var box = CGRect(x: 0, y: 0, width: turned ? crop.height : crop.width, height: turned ? crop.width : crop.height)
    let pageBox = NSData(bytes: &box, length: MemoryLayout<CGRect>.size)
    pdf.beginPDFPage([kCGPDFContextMediaBox: pageBox] as CFDictionary)
    pdf.saveGState()
    pdf.concatenate(page.getDrawingTransform(.cropBox, rect: box, rotate: 0, preserveAspectRatio: true))
    pdf.drawPDFPage(page)
    pdf.restoreGState()
    pdf.saveGState()
    pdf.clip(to: box)
    pdf.translateBy(x: 0, y: box.height)
    pdf.scaleBy(x: box.width / slide.width, y: -box.height / slide.height)
    for element in slide.elements {
        if let image = element.image { drawImage(image, in: pdf) }
        if let stroke = element.stroke { drawStroke(stroke, in: pdf) }
    }
    pdf.restoreGState()
    pdf.endPDFPage()
}
pdf.closePDF()
