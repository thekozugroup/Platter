import { gzipSync } from 'node:zlib';

// An independently encoded, synthetic gzip + big-endian Java NBT document.
// No game, Mojang software or uploaded world is needed for this test.
export function minecraftSave(release, snapshot = 0) {
  const text = (value) => {
    const size = Buffer.alloc(2);
    size.writeUInt16BE(Buffer.byteLength(value));
    return Buffer.concat([size, Buffer.from(value)]);
  };
  const name = (tag, key) => Buffer.concat([Buffer.from([tag]), text(key)]);
  const id = Buffer.alloc(4);
  id.writeInt32BE(4189);
  return gzipSync(
    Buffer.concat([
      name(10, ''),
      name(10, 'Data'),
      name(8, 'LevelName'),
      text('private-world'),
      name(3, 'DataVersion'),
      id,
      name(10, 'Version'),
      name(3, 'Id'),
      id,
      name(8, 'Name'),
      text(release),
      name(1, 'Snapshot'),
      Buffer.from([snapshot, 0, 0, 0]),
    ]),
  );
}
