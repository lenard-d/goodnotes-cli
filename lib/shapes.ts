// Decodes recognized shapes (item type 9) for the PDF export.
// The outline of a shape is a separate pen stroke (field 5 links it), which the export
// draws anyway. The shape record adds the geometry and a fill. Goodnotes draws the fill
// opaque: the stored color at its stored alpha over white, hiding the paper below.
import { fields, type Field, type FieldOf } from './protobuf.ts';

export interface Curve { control: number[]; end: number[]; width?: number }
export interface StrokePath { start: number[]; width?: number; curves: Curve[] }
/** A pen stroke or line for the renderer, in page units. */
export interface Stroke { paths: StrokePath[]; width: number; color: number[] }
export type Shape = { fill: number[] } & ({ kind: 'polygon'; points: number[][] } | { kind: 'rectangle'; rect: number[] } |
  { kind: 'ellipse'; center: number[]; radii: number[]; rotation: number });

const find = <Wire extends 0 | 1 | 2 | 5 = 2>(entries: Field[], number: number, wire: Wire = 2 as Wire) =>
  entries.find((field): field is FieldOf<Wire> => field.number === number && field.wire === wire);
const float = (entries: Field[], number: number, fallback = 0) => {
  const field = find(entries, number, 5);
  return field ? field.value.readFloatLE() : fallback;
};
const pair = (buffer?: Buffer) => {
  const entries = fields(buffer ?? Buffer.alloc(0));
  return [float(entries, 1), float(entries, 2)];
};

// Color over white, as an opaque RGB value. A missing component is 0.
function opaqueFill(buffer: Buffer): number[] {
  const entries = fields(buffer);
  const [red, green, blue, alpha] = [1, 2, 3, 4].map(number => Math.min(1, Math.max(0, float(entries, number))));
  return [red, green, blue].map(value => value * alpha + (1 - alpha)).concat(alpha > 0 ? 1 : 0);
}

/**
 * Returns { kind, ..., fill } in page units. Kinds: polygon (points), rectangle
 * (x, y, width, height) and ellipse (center, radii, rotation in radians).
 */
export function decodeShape(buffer: Buffer): Shape {
  const entries = fields(buffer);
  const geometry = find(entries, 4);
  if (!geometry) throw new Error('Unsupported shape');
  // Field 2 is the shape's bounds on the page. Moved polygons keep their old points
  // plus an offset, so the points are shifted to fit these bounds.
  const bounds = fields(find(entries, 2)?.value ?? Buffer.alloc(0));
  const [left, top] = pair(find(bounds, 1)?.value);
  const fill = find(entries, 7) ? opaqueFill(find(entries, 7)!.value) : [0, 0, 0, 0];
  const [shape] = fields(geometry.value);
  if (!shape || shape.wire !== 2) throw new Error('Unsupported shape');
  const parts = fields(shape.value);
  let result: Record<string, unknown>;
  if (shape.number === 1 || shape.number === 2) {
    let points = parts.filter((part): part is FieldOf<2> => part.number === 1 && part.wire === 2).map(part => pair(part.value));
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
  return { ...result, fill } as Shape;
}

/**
 * Straight line (item type 22): 20.1.1 start point, 20.3.1 end point, 32.1 width,
 * 32.3.1 color, 31 = 1 an arrow head at the end. Returns a stroke for the renderer.
 */
export function decodeLine(buffer: Buffer): Stroke {
  const entries = fields(buffer);
  const ends = fields(find(entries, 20)?.value ?? Buffer.alloc(0));
  const point = (number: number) => pair(find(fields(find(ends, number)?.value ?? Buffer.alloc(0)), 1)?.value);
  const style = fields(find(entries, 32)?.value ?? Buffer.alloc(0));
  const colorField = find(fields(find(style, 3)?.value ?? Buffer.alloc(0)), 1);
  const color = colorField ? [1, 2, 3, 4].map(number => float(fields(colorField.value), number)) : [0, 0, 0, 1];
  const start = point(1);
  const end = point(3);
  const width = float(style, 1, 1);
  if (![...start, ...end, width, ...color].every(Number.isFinite) || width <= 0) throw new Error('Invalid line');
  const straight = (from: number[], to: number[]): StrokePath => ({ start: from, curves: [{ control: [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2], end: to }] });
  const paths = [straight(start, end)];
  // Field 31 = 1 marks an arrow. Goodnotes draws an open head at the end point.
  if (find(entries, 31, 0)?.value === 1n) {
    const angle = Math.atan2(end[1] - start[1], end[0] - start[0]);
    const length = Math.max(8, width * 4);
    for (const side of [-1, 1]) {
      const wing = angle + Math.PI + side * Math.PI / 6;
      paths.push(straight(end, [end[0] + Math.cos(wing) * length, end[1] + Math.sin(wing) * length]));
    }
  }
  return { paths, width, color };
}
