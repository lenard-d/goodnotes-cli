import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeTextBox21, decodeTextBox8, textRuns } from '../lib/textbox.mjs';

// Minimal Protobuf writers. Lengths stay below 128, so one length byte is enough.
const key = (number, wire) => { const tag = (number << 3) | wire; return Buffer.from(tag < 128 ? [tag] : [(tag & 127) | 128, tag >> 7]); };
const bytes = (number, value) => Buffer.concat([key(number, 2), Buffer.from([value.length]), Buffer.from(value)]);
const float = (number, value) => { const b = Buffer.alloc(4); b.writeFloatLE(value); return Buffer.concat([key(number, 5), b]); };
const varint = (number, value) => Buffer.concat([key(number, 0), Buffer.from([value])]);
const msg = (number, ...parts) => bytes(number, Buffer.concat(parts));
const pair = (number, a, b) => msg(number, float(1, a), float(2, b));
const rgba = (number, ...values) => msg(number, ...values.map((value, index) => float(index + 1, value)));

test('reads the text area and RTF of an older text box', () => {
  const rtf = '{\\rtf1 Hallo}';
  const box = decodeTextBox8(Buffer.concat([msg(3, pair(1, 11, 20), pair(2, 300, 40)), bytes(6, rtf)]));
  assert.deepEqual(box.rect, [11, 20, 300, 40]);
  assert.equal(Buffer.from(box.rtf, 'base64').toString(), rtf);
  assert.throws(() => decodeTextBox8(pair(3, 1, 1)), /Unsupported text box/);
});

test('reads layout, transparent fill and border of a current text box', () => {
  const record = Buffer.concat([
    msg(20, pair(1, 100, 200), float(3, 1)),
    msg(30, rgba(1, 1, 1, 1)), // no alpha: transparent
    msg(31, float(1, 3), msg(3, rgba(1, 0.1, 0.1, 0.1, 1))),
    msg(32, msg(1, bytes(2, 'FRAME')), pair(2, 300, 28), msg(5, msg(1, bytes(30, 'Helvetica Neue'), float(40, 23))),
      msg(10, float(1, 10), float(2, 10), float(3, 10), float(4, 10))),
  ]);
  const box = decodeTextBox21(record);
  assert.deepEqual(box.box, [100, 200, 320, 48]);
  assert.deepEqual(box.textRect, [110, 210, 300, 28]);
  assert.deepEqual(box.fill, [1, 1, 1, 0]);
  assert.equal(box.border.width, 3);
  assert.equal(box.border.color[3], 1);
  assert.equal(box.frame.toString(), 'FRAME');
  assert.deepEqual(box.defaults, { font: 'Helvetica Neue', size: 23 });
});

test('turns decompressed runs into styled text with defaults', () => {
  const payload = Buffer.concat([
    msg(1, bytes(1, 'S. 106\n'), msg(2, rgba(3, 0, 0, 0, 1), float(40, 17))),
    msg(1, bytes(1, 'Lage'), msg(2, varint(2, 1))),
    msg(1, bytes(1, '')),
  ]);
  assert.deepEqual(textRuns(payload, { font: 'Helvetica Neue', size: 20 }), [
    { text: 'S. 106\n', font: 'Helvetica Neue', size: 17, color: [0, 0, 0, 1] },
    { text: 'Lage', font: 'Helvetica Neue', size: 20, underline: true },
  ]);
});
