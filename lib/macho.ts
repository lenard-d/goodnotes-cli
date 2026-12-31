// Add a startup guard to a thin, unencrypted arm64 executable with header space.
export function addGuardLoadCommand(input: Buffer, path: string): Buffer {
  const bytes = Buffer.from(input);
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== 0x100000c) {
    throw new Error('Expected a thin arm64 Mach-O executable.');
  }
  const count = bytes.readUInt32LE(16);
  const size = bytes.readUInt32LE(20);
  const end = 32 + size;
  let offset = 32;
  let firstData = bytes.length;
  for (let index = 0; index < count; index++) {
    if (offset + 8 > end || end > bytes.length) throw new Error('Invalid Mach-O commands.');
    const tag = bytes.readUInt32LE(offset);
    const length = bytes.readUInt32LE(offset + 4);
    if (length < 8 || length % 8 || offset + length > end) throw new Error('Invalid Mach-O command size.');
    if (tag === 0x19) {
      if (length < 72 || 72 + bytes.readUInt32LE(offset + 64) * 80 > length) throw new Error('Invalid Mach-O segment.');
      for (let section = offset + 72; section + 80 <= offset + length; section += 80) {
        const fileOffset = bytes.readUInt32LE(section + 48);
        if (fileOffset) firstData = Math.min(firstData, fileOffset);
      }
    }
    if (tag === 0x2c && (length < 24 || bytes.readUInt32LE(offset + 16) !== 0)) {
      throw new Error('Cannot change an encrypted executable.');
    }
    offset += length;
  }
  if (offset !== end) throw new Error('Mach-O command count does not match its size.');
  if (!path.startsWith('@executable_path/') || /[\u0000-\u001f]/u.test(path)) throw new Error('Invalid guard path.');
  const name = Buffer.from(path + '\0');
  const length = Math.ceil((24 + name.length) / 8) * 8;
  if (end + length > firstData || bytes.subarray(end, end + length).some(byte => byte !== 0)) {
    throw new Error('The executable has no empty space for a startup guard.');
  }
  bytes.writeUInt32LE(0xc, end);
  bytes.writeUInt32LE(length, end + 4);
  bytes.writeUInt32LE(24, end + 8);
  name.copy(bytes, end + 24);
  bytes.writeUInt32LE(count + 1, 16);
  bytes.writeUInt32LE(size + length, 20);
  return bytes;
}
