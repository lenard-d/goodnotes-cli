import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeShape } from '../lib/shapes.mjs';

const f32 = (number, value) => { const b = Buffer.alloc(5); b[0] = (number << 3) | 5; b.writeFloatLE(value, 1); return b; };
const msg = (number, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([(number << 3) | 2, body.length]), body]); };
const pair = (number, x, y) => msg(number, f32(1, x), f32(2, y));
const fill = msg(7, f32(1, 1), f32(4, 0.1));

test('decodes a rectangle from center and size with an opaque fill over white', () => {
  const shape = decodeShape(Buffer.concat([msg(4, msg(3, pair(1, 50, 40), pair(2, 20, 10))), fill]));
  assert.deepEqual(shape.rect, [40, 35, 20, 10]);
  assert.deepEqual(shape.fill.map(v => +v.toFixed(2)), [1, 0.9, 0.9, 1]);
});

test('decodes a rotated ellipse', () => {
  const shape = decodeShape(Buffer.concat([msg(4, msg(4, pair(1, 5, 6), pair(2, 3, 2), f32(3, 0.5))), fill]));
  assert.equal(shape.kind, 'ellipse');
  assert.deepEqual(shape.center, [5, 6]);
  assert.equal(+shape.rotation.toFixed(2), 0.5);
});

test('moves polygon points into the stored bounds', () => {
  const points = msg(1, pair(1, 100, 100), pair(1, 110, 100), pair(1, 100, 120));
  const shape = decodeShape(Buffer.concat([msg(2, pair(1, 40, 50), pair(2, 10, 20)), msg(4, points)]));
  assert.deepEqual(shape.points, [[40, 50], [50, 50], [40, 70]]);
  assert.equal(shape.fill[3], 0);
});

test('rejects a shape without geometry', () => {
  assert.throws(() => decodeShape(fill), /Unsupported shape/);
});

test('decodes a straight line as a stroke', async () => {
  const { decodeLine } = await import('../lib/shapes.mjs');
  const varint = value => value < 128 ? [value] : [(value & 127) | 128, value >> 7];
  const f32b = (number, value) => { const b = Buffer.alloc(4); b.writeFloatLE(value); return Buffer.concat([Buffer.from(varint((number << 3) | 5)), b]); };
  const m = (number, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([...varint((number << 3) | 2), body.length]), body]); };
  const point = (number, x, y) => m(number, m(1, f32b(1, x), f32b(2, y)));
  const line = decodeLine(Buffer.concat([
    m(20, point(1, 0, 0), point(3, 10, 20)),
    m(32, f32b(1, 3), m(3, m(1, f32b(1, 1), f32b(4, 1)))),
  ]));
  assert.deepEqual(line.paths[0].start, [0, 0]);
  assert.deepEqual(line.paths[0].curves[0].end, [10, 20]);
  assert.equal(line.width, 3);
  assert.deepEqual(line.color, [1, 0, 0, 1]);
  assert.equal(line.paths.length, 1);
  const arrow = decodeLine(Buffer.concat([m(20, point(1, 0, 0), point(3, 100, 0)), Buffer.from([...varint(31 << 3), 1])]));
  assert.equal(arrow.paths.length, 3);
  assert.deepEqual(arrow.paths[1].start, [100, 0]);
  assert.ok(arrow.paths[1].curves[0].end[0] < 100);
});
