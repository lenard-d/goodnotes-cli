import AppKit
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
    let rotation: Int?  // quarter turns clockwise that Goodnotes applies when it shows the page
    let elements: [Element]
}

struct PlacedImage: Decodable {
    let file: String
    let rect: [CGFloat]  // x, y, width, height in page units
    let crop: [CGFloat]  // visible part, same units
}

struct TextBorder: Decodable {
    let width: CGFloat
    let color: [CGFloat]
}

struct TextRun: Decodable {
    let text: String
    let font: String?
    let size: CGFloat?
    let color: [CGFloat]?
    let underline: Bool?
    let strike: Bool?
    let italic: Bool?
    let bold: Bool?
}

// Type 8 sets rtf (base64). Type 21 sets runs, box, fill and border.
struct TextBox: Decodable {
    let rect: [CGFloat]
    let rtf: String?
    let runs: [TextRun]?
    let box: [CGFloat]?
    let fill: [CGFloat]?
    let border: TextBorder?
    let scale: CGFloat?
    let cornerRadius: CGFloat?  // sticky notes only
    let author: String?  // sticky notes only, drawn at the bottom left
}

// Fill of a recognized shape. Its outline is a separate stroke element.
struct Shape: Decodable {
    let kind: String  // polygon, rectangle or ellipse
    let points: [[CGFloat]]?
    let rect: [CGFloat]?
    let center: [CGFloat]?
    let radii: [CGFloat]?
    let rotation: CGFloat?
    let fill: [CGFloat]
}

// Exactly one field is set. Elements are drawn in stored order.
struct Element: Decodable {
    let stroke: Stroke?
    let image: PlacedImage?
    let text: TextBox?
    let shape: Shape?
}

func drawShape(_ shape: Shape, in context: CGContext) {
    guard shape.fill[3] > 0 else { return }
    let path = CGMutablePath()
    switch shape.kind {
    case "polygon":
        guard let points = shape.points, let first = points.first else { fatalError("Invalid polygon") }
        path.move(to: CGPoint(x: first[0], y: first[1]))
        for point in points.dropFirst() { path.addLine(to: CGPoint(x: point[0], y: point[1])) }
        path.closeSubpath()
    case "rectangle":
        guard let r = shape.rect else { fatalError("Invalid rectangle") }
        path.addRect(CGRect(x: r[0], y: r[1], width: r[2], height: r[3]))
    case "ellipse":
        guard let c = shape.center, let r = shape.radii else { fatalError("Invalid ellipse") }
        let transform = CGAffineTransform(translationX: c[0], y: c[1]).rotated(by: shape.rotation ?? 0)
        path.addEllipse(in: CGRect(x: -r[0], y: -r[1], width: 2 * r[0], height: 2 * r[1]), transform: transform)
    default:
        fatalError("Unsupported shape kind")
    }
    context.saveGState()
    context.addPath(path)
    context.setFillColor(cgColor(shape.fill))
    context.fillPath()
    context.restoreGState()
}

func cgColor(_ value: [CGFloat]) -> CGColor {
    CGColor(red: value[0], green: value[1], blue: value[2], alpha: value[3])
}

func font(_ run: TextRun, scale: CGFloat) -> NSFont {
    let size = (run.size ?? 17) * scale
    let name = run.font ?? "Helvetica Neue"
    var font = NSFont(name: name, size: size)
        ?? NSFontManager.shared.font(withFamily: name, traits: [], weight: 5, size: size)
        ?? NSFont.systemFont(ofSize: size)
    if run.bold == true { font = NSFontManager.shared.convert(font, toHaveTrait: .boldFontMask) }
    if run.italic == true { font = NSFontManager.shared.convert(font, toHaveTrait: .italicFontMask) }
    return font
}

func attributedText(_ box: TextBox) -> NSAttributedString? {
    if let rtf = box.rtf {
        guard let data = Data(base64Encoded: rtf) else { fatalError("Invalid text box RTF") }
        return NSAttributedString(rtf: data, documentAttributes: nil)
    }
    let text = NSMutableAttributedString()
    for run in box.runs ?? [] {
        var attributes: [NSAttributedString.Key: Any] = [
            .font: font(run, scale: box.scale ?? 1),
            .foregroundColor: NSColor(cgColor: cgColor(run.color ?? [0, 0, 0, 1])) ?? .black,
        ]
        if run.underline == true { attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue }
        if run.strike == true { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
        text.append(NSAttributedString(string: run.text, attributes: attributes))
    }
    return text
}

func drawText(_ box: TextBox, in context: CGContext) {
    if let frame = box.box.map(rect) {
        if let fill = box.fill, fill[3] > 0 {
            let radius = min(box.cornerRadius ?? 0, frame.width / 2, frame.height / 2)
            context.addPath(CGPath(roundedRect: frame, cornerWidth: radius, cornerHeight: radius, transform: nil))
            context.setFillColor(cgColor(fill))
            context.fillPath()
        }
        if let author = box.author, !author.isEmpty {
            let scale = box.scale ?? 1
            let attributes: [NSAttributedString.Key: Any] = [
                .font: NSFont(name: "Helvetica Neue", size: 12 * scale) ?? NSFont.systemFont(ofSize: 12 * scale),
                .foregroundColor: NSColor(white: 0, alpha: 0.7),
            ]
            let previous = NSGraphicsContext.current
            NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
            NSAttributedString(string: author, attributes: attributes)
                .draw(at: CGPoint(x: frame.minX + 8 * scale, y: frame.maxY - 22 * scale))
            NSGraphicsContext.current = previous
        }
        if let border = box.border, border.width > 0, border.color[3] > 0 {
            context.setStrokeColor(cgColor(border.color))
            context.setLineWidth(border.width * (box.scale ?? 1))
            context.stroke(frame)
        }
    }
    guard let text = attributedText(box), text.length > 0 else { return }
    // The page context has y pointing down, which matches a flipped AppKit context.
    let previous = NSGraphicsContext.current
    NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
    let area = rect(box.rect)
    text.draw(with: CGRect(x: area.minX, y: area.minY, width: area.width, height: .greatestFiniteMagnitude),
              options: [.usesLineFragmentOrigin, .usesFontLeading])
    NSGraphicsContext.current = previous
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
    // A page turned in Goodnotes keeps background and notes in unturned coordinates.
    // The output page gets the shown size, and everything is drawn turned.
    let quarter = ((slide.rotation ?? 0) % 4 + 4) % 4
    var shown = quarter % 2 == 0 ? box : CGRect(x: 0, y: 0, width: box.height, height: box.width)
    let pageBox = NSData(bytes: &shown, length: MemoryLayout<CGRect>.size)
    pdf.beginPDFPage([kCGPDFContextMediaBox: pageBox] as CFDictionary)
    pdf.saveGState()
    switch quarter {
    case 1: pdf.translateBy(x: 0, y: box.width); pdf.rotate(by: -.pi / 2)
    case 2: pdf.translateBy(x: box.width, y: box.height); pdf.rotate(by: .pi)
    case 3: pdf.translateBy(x: box.height, y: 0); pdf.rotate(by: .pi / 2)
    default: break
    }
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
        if let text = element.text { drawText(text, in: pdf) }
        if let shape = element.shape { drawShape(shape, in: pdf) }
    }
    pdf.restoreGState()
    pdf.restoreGState()
    pdf.endPDFPage()
}
pdf.closePDF()
