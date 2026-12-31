const address = 0x1036e8ac0n;
const original = Buffer.from('e40b0094e10300aa80d604f000801891020080d2030080529dc7ce95f40300aa88008052287c00a93f7c01a9', 'hex');

interface Segment { vm: bigint; file: bigint; size: bigint }

function layout(bytes: Buffer) {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== 0x100000c) throw new Error('Expected a thin arm64 executable.');
  const count = bytes.readUInt32LE(16), end = 32 + bytes.readUInt32LE(20);
  if (end > bytes.length) throw new Error('Invalid Mach-O header.');
  let offset = 32, firstData = bytes.length;
  const segments: Segment[] = [];
  for (let index = 0; index < count; index++) {
    if (offset + 8 > end) throw new Error('Invalid Mach-O load commands.');
    const tag = bytes.readUInt32LE(offset), size = bytes.readUInt32LE(offset + 4);
    if (size < 8 || size % 8 || offset + size > end) throw new Error('Invalid Mach-O command size.');
    if (tag === 0x19) {
      if (size < 72 || 72 + bytes.readUInt32LE(offset + 64) * 80 > size) throw new Error('Invalid Mach-O segment.');
      segments.push({ vm: bytes.readBigUInt64LE(offset + 24), file: bytes.readBigUInt64LE(offset + 40), size: bytes.readBigUInt64LE(offset + 48) });
      for (let section = offset + 72; section + 80 <= offset + size; section += 80) {
        const start = bytes.readUInt32LE(section + 48);
        if (start) firstData = Math.min(firstData, start);
      }
    }
    if (tag === 0x2c && (size < 24 || bytes.readUInt32LE(offset + 16))) throw new Error('Cannot change an encrypted executable.');
    offset += size;
  }
  if (offset !== end) throw new Error('Mach-O command count does not match.');
  return { count, end, firstData, segments };
}

function moveWord(register: number, value: bigint): number[] {
  return [0, 1, 2, 3].map(part => Number((part ? 0xf2800000n : 0xd2800000n) |
    (BigInt(part) << 21n) | (((value >> BigInt(part * 16)) & 0xffffn) << 5n) | BigInt(register)));
}

// Only the offline copy's missing-identity branch changes. Existing identities keep their native path.
export function patchNativeIdentity(input: Buffer, identity: string) {
  if (typeof identity !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(identity)) throw new Error('Native offline operations require a local identity with 1 to 256 visible ASCII characters.');
  const bytes = Buffer.from(input);
  const { count, end, firstData, segments } = layout(bytes);
  const codeSegment = segments.find(segment => address >= segment.vm && address + 44n <= segment.vm + segment.size);
  if (!codeSegment) throw new Error('The native identity branch is outside the executable segments.');
  const code = Number(codeSegment.file + address - codeSegment.vm);
  if (code + original.length > bytes.length || !bytes.subarray(code, code + original.length).equals(original)) throw new Error('The native identity instructions differ from the verified build.');
  const literal = Buffer.from(identity + '\0');
  const literalOffset = end + 40;
  const reservedEnd = Math.ceil((literalOffset + literal.length) / 8) * 8;
  if (reservedEnd > firstData || bytes.subarray(end, reservedEnd).some(byte => byte !== 0)) throw new Error('No empty header space for the native identity literal.');
  const literalSegment = segments.find(segment => BigInt(literalOffset) >= segment.file && BigInt(reservedEnd) <= segment.file + segment.size);
  if (!literalSegment) throw new Error('The identity literal is outside a mapped segment.');
  const literalAddress = literalSegment.vm + BigInt(literalOffset) - literalSegment.file;
  const stringPointer = literalAddress - 32n;
  const firstWord = 0xd000000000000000n | BigInt(identity.length);
  const pointerInstruction = address + 16n;
  const pageDelta = (stringPointer >> 12n) - (pointerInstruction >> 12n);
  if (pageDelta < -0x100000n || pageDelta >= 0x100000n) throw new Error('Identity literal exceeds the arm64 relative address range.');
  const immediate = BigInt.asUintN(21, pageDelta);
  const adrp = Number(0x90000000n | ((immediate & 3n) << 29n) | ((immediate >> 2n) << 5n) | 19n);
  const add = Number(0x91000000n | ((stringPointer & 0xfffn) << 10n) | (19n << 5n) | 19n);
  const instructions = [...moveWord(21, firstWord), adrp, add, 0xb2410273,
    0xa9014ed5, 0xa9074ed5, 0x14000000 + Number((0x1036e8b14n - (address + 36n)) / 4n), 0xd503201f];
  assertInstructionCount(instructions);
  instructions.forEach((word, index) => bytes.writeUInt32LE(word, code + index * 4));
  bytes.writeUInt32LE(0x31, end); bytes.writeUInt32LE(40, end + 4);
  bytes.write('GNCLIIdentity', end + 8, 'ascii');
  bytes.writeBigUInt64LE(BigInt(literalOffset), end + 24);
  bytes.writeBigUInt64LE(BigInt(literal.length), end + 32);
  literal.copy(bytes, literalOffset);
  bytes.writeUInt32LE(count + 1, 16); bytes.writeUInt32LE(end + 40 - 32, 20);
  return { bytes, identity, literalAddress: literalAddress.toString(), firstWord: firstWord.toString() };
}

function assertInstructionCount(instructions: number[]): void {
  if (instructions.length * 4 !== original.length) throw new Error('Invalid native identity patch size.');
}

// The new lab bundle has no account onboarding state. Enter its local library directly.
export function patchOfflineLibraryEntry(input: Buffer): Buffer {
  const bytes = Buffer.from(input), target = 0x1004df30cn;
  const segment = layout(bytes).segments.find(segment => target >= segment.vm && target + 12n <= segment.vm + segment.size);
  if (!segment) throw new Error('The offline library entry is outside the executable segments.');
  const offset = Number(segment.file + target - segment.vm);
  if (bytes.subarray(offset, offset + 12).toString('hex') !== '000100368102001200008052') throw new Error('The offline library entry differs from the verified build.');
  bytes.writeUInt32LE(0x14000008, offset);
  return bytes;
}
