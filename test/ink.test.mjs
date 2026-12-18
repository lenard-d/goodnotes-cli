import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeImage, decodeStroke } from '../lib/ink.mjs';

// Minimal Protobuf writers for the test records.
const key = (number, wire) => Buffer.from([(number << 3) | wire]);
const bytes = (number, value) => Buffer.concat([key(number, 2), Buffer.from([value.length]), value]);
const float = (number, value) => { const b = Buffer.alloc(4); b.writeFloatLE(value); return Buffer.concat([key(number, 5), b]); };
const pair = (number, a, b) => bytes(number, Buffer.concat([float(1, a), float(2, b)]));
const rect = (number, a, b, c, d) => bytes(number, Buffer.concat([pair(1, a, b), pair(2, c, d)]));

test('decodes an image item with its placed rectangle and crop', () => {
  const id = 'BABABABA-2222-4222-8222-BABABABABABA';
  const item = Buffer.concat([bytes(1, Buffer.from('ITEM')), rect(2, 10, 20, 100, 50), rect(3, 60, 45, 100, 50), bytes(4, Buffer.from(id))]);
  assert.deepEqual(decodeImage(item), { attachment: id, rect: [10, 20, 100, 50], crop: [10, 20, 100, 50] });
  assert.throws(() => decodeImage(Buffer.concat([rect(2, 0, 0, 1, 1), rect(3, 0, 0, 1, 1), bytes(4, Buffer.from('../x'))])), /Unsupported image/);
});

test('decodes a pressure-sensitive stroke with a width per point', () => {
  const format = 'vA(v)A(u)A(u)A(v)A(v)A(u)A(u)A(u)A(u)A(v)';
  const u16 = values => { const b = Buffer.alloc(4 + values.length * 2); b.writeUInt32LE(values.length); values.forEach((v, i) => b.writeUInt16LE(v, 4 + i * 2)); return b; };
  const f32 = values => { const b = Buffer.alloc(4 + values.length * 4); b.writeUInt32LE(values.length); values.forEach((v, i) => b.writeFloatLE(v, 4 + i * 4)); return b; };
  const data = Buffer.concat([Buffer.from([2, 0]), u16([0, 1]), f32([1, 2, 0.5]), f32([3, 4, 0.5, 5, 6, 0.75]), u16([]), u16([]), f32([]), f32([]), f32([]), f32([]), u16([])]);
  const head = Buffer.concat([Buffer.from('tpl\0'), Buffer.alloc(4), Buffer.from(format + '\0')]);
  const record = Buffer.concat([head, data]);
  record.writeUInt32LE(record.length, 4);
  const stroke = decodeStroke(record, [{ number: 4, wire: 2, value: float(4, 1) }]);
  assert.deepEqual(stroke.paths, [{ start: [1, 2], width: 1, curves: [{ control: [3, 4], end: [5, 6], width: 1.5 }] }]);
  assert.deepEqual(stroke.color, [0, 0, 0, 1]);
});
