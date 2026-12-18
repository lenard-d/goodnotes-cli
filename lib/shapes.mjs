// Decodes recognized shapes (item type 9) for the PDF export.
// The outline of a shape is a separate pen stroke (field 5 links it), which the export
// draws anyway. The shape record adds the geometry and a fill. Goodnotes draws the fill
// opaque: the stored color at its stored alpha over white, hiding the paper below.
import { fields } from './protobuf.mjs';

const find = (entries, number, wire = 2) => entries.find(field => field.number === number && field.wire === wire);
const float = (entries, number, fallback = 0) => {
  const field = find(entries, number, 5);
  return field ? field.value.readFloatLE() : fallback;
};
const pair = buffer => {
  const entries = fields(buffer ?? Buffer.alloc(0));
  return [float(entries, 1), float(entries, 2)];
};

// Color over white, as an opaque RGB value. A missing component is 0.
function opaqueFill(buffer) {
  const entries = fields(buffer);
  const [red, green, blue, alpha] = [1, 2, 3, 4].map(number => Math.min(1, Math.max(0, float(entries, number))));
  return [red, green, blue].map(value => value * alpha + (1 - alpha)).concat(alpha > 0 ? 1 : 0);
}

/**
 * Returns { kind, ..., fill } in page units. Kinds: polygon (points), rectangle
 * (x, y, width, height) and ellipse (center, radii, rotation in radians).
 */
export function decodeShape(buffer) {
  const entries = fields(buffer);
  const geometry = find(entries, 4);
  if (!geometry) throw new Error('Unsupported shape');
  // Field 2 is the shape's bounds on the page. Moved polygons keep their old points
  // plus an offset, so the points are shifted to fit these bounds.
  const bounds = fields(find(entries, 2)?.value ?? Buffer.alloc(0));
  const [left, top] = pair(find(bounds, 1)?.value);
  const fill = find(entries, 7) ? opaqueFill(find(entries, 7).value) : [0, 0, 0, 0];
  const [shape] = fields(geometry.value);
  if (!shape || shape.wire !== 2) throw new Error('Unsupported shape');
  const parts = fields(shape.value);
  let result;
  if (shape.number === 1 || shape.number === 2) {
    let points = parts.filter(part => part.number === 1 && part.wire === 2).map(part => pair(part.value));
    if (points.length < 2) throw new Error('Unsupported shape');
    if (find(entries, 2)) {
      const dx = left - Math.min(...points.map(([x]) => x));
      const dy = top - Math.min(...points.map(([, y]) => y));
      points = points.map(([x, y]) => [x + dx, y + dy]);
    }
    result = { kind: 'polygon', points };
  } else if (shape.number === 3) {
    const [cx, cy] = pair(find(parts, 1)?.value);
    const [width, height] = pair(find(parts, 2)?.value);
    result = { kind: 'rectangle', rect: [cx - width / 2, cy - height / 2, width, height] };
  } else if (shape.number === 4) {
    const [cx, cy] = pair(find(parts, 1)?.value);
    const [rx, ry] = pair(find(parts, 2)?.value);
    result = { kind: 'ellipse', center: [cx, cy], radii: [rx, ry], rotation: float(parts, 3) };
  } else {
    throw new Error(`Unsupported shape kind ${shape.number}`);
  }
  if (JSON.stringify(result).includes('null')) throw new Error('Invalid shape geometry');
  return { ...result, fill };
}
