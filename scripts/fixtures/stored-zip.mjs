import { crc32 } from 'node:zlib';

// Uncompressed entries generated locally for tests.
export function storedZip(filename, bytes, extras = []) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [path, body] of [[filename, bytes], ...extras]) {
    const name = Buffer.from(path);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(body), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    local.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    parts.push(local, name, body);
    directory.push(record, name);
    offset += local.length + name.length + body.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(extras.length + 1, 8);
  end.writeUInt16LE(extras.length + 1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}
