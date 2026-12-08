import CoreGraphics
import Foundation

struct Curve: Decodable {
    let control: [CGFloat]
    let end: [CGFloat]
}

struct StrokePath: Decodable {
    let start: [CGFloat]
    let curves: [Curve]
}

struct Stroke: Decodable {
    let paths: [StrokePath]
    let width: CGFloat
    let color: [CGFloat]
}

struct Slide: Decodable {
    let number: Int
    let width: CGFloat
    let height: CGFloat
    let strokes: [Stroke]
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
            let radius = stroke.width / 2
            context.fillEllipse(in: CGRect(x: start.x - radius, y: start.y - radius,
                                           width: stroke.width, height: stroke.width))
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

let input = URL(fileURLWithPath: CommandLine.arguments[1])
let data = URL(fileURLWithPath: CommandLine.arguments[2])
let output = URL(fileURLWithPath: CommandLine.arguments[3])
let slides = try JSONDecoder().decode([Slide].self, from: Data(contentsOf: data))
guard let document = CGPDFDocument(input as CFURL), !slides.isEmpty,
      let pdf = CGContext(output as CFURL, mediaBox: nil, nil) else { fatalError("Cannot create PDF") }

for slide in slides {
    guard let page = document.page(at: slide.number), page.rotationAngle == 0 else {
        fatalError("Unexpected original PDF page")
    }
    var box = page.getBoxRect(.cropBox)
    let pageBox = NSData(bytes: &box, length: MemoryLayout<CGRect>.size)
    pdf.beginPDFPage([kCGPDFContextMediaBox: pageBox] as CFDictionary)
    pdf.drawPDFPage(page)
    pdf.saveGState()
    pdf.clip(to: box)
    pdf.translateBy(x: box.minX, y: box.maxY)
    pdf.scaleBy(x: box.width / slide.width, y: -box.height / slide.height)
    for stroke in slide.strokes {
        drawStroke(stroke, in: pdf)
    }
    pdf.restoreGState()
    pdf.endPDFPage()
}
pdf.closePDF()
